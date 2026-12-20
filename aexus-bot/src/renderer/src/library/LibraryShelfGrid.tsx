import { forwardRef, memo, useMemo, useRef } from 'react';
import type { CloudHost } from '../../../shared/remote';
import { RootFolderCardItem, SubfolderEntryCardItem, type RemoteHostChip } from './LibraryShelfItems';
import { lt, useI18n } from './libraryText';
import { resolveSubfolderEmployee, type ShelfFolderCard } from './libraryViewModel';
import {
  useShelfNavigation,
  type ShelfDirectory,
  type ShelfHandle,
  type ShelfRoot,
  type ShelfRootSection,
} from './useShelfNavigation';

export type LibraryShelfGridHandle = ShelfHandle;
export type LibraryShelfGridProps =
  | (ShelfRoot & {
      currentFolderId: string;
      shelfScrollRef: React.RefObject<HTMLDivElement | null>;
    })
  | (ShelfDirectory & {
      activeHostInFolder: CloudHost | null;
      cloudHosts: CloudHost[];
      shelfScrollRef: React.RefObject<HTMLDivElement | null>;
    });

export const LibraryShelfGrid = memo(
  forwardRef<LibraryShelfGridHandle, LibraryShelfGridProps>(function LibraryShelfGrid(props, ref) {
    const { language } = useI18n();
    const gridRef = useRef<HTMLDivElement | null>(null);
    const rootFolderId = props.mode === 'root' ? props.currentFolderId : '';
    const rootCardsInput = props.mode === 'root' ? props.displayedRootCards : null;

    const rootSections = useMemo<ShelfRootSection[]>(() => {
      if (!rootCardsInput) return [];
      if (rootFolderId !== 'root') {
        return [{ key: rootFolderId, label: '', cards: rootCardsInput }];
      }
      const defs: Array<{ key: ShelfFolderCard['section']; label: string }> = [
        { key: 'hosts', label: lt('Hosts & Devices', '主机与设备') },
        { key: 'workspaces', label: lt('Workspaces', '员工工作区') },
        { key: 'groups', label: lt('Groups', '群组目录') },
        { key: 'channels', label: lt('Channels', '频道归档') },
      ];
      return defs
        .map((def) => ({
          key: def.key,
          label: def.label,
          cards: rootCardsInput.filter((c) => c.section === def.key),
        }))
        .filter((sec) => sec.cards.length > 0);
    }, [rootCardsInput, rootFolderId, language]);

    const showSectionHeads =
      props.mode === 'root' && props.currentFolderId === 'root' && rootSections.length > 1;

    const { windowState, sessionStore, onEntryKey, onRootKey } = useShelfNavigation(
      props,
      ref,
      'grid',
      gridRef,
      props.shelfScrollRef,
      props.mode === 'root' ? rootSections : undefined,
      showSectionHeads,
    );

    const flatRootCards = useMemo(
      () => (props.mode === 'root' ? rootSections.flatMap((sec) => sec.cards) : []),
      [props.mode, rootSections],
    );

    if (props.mode === 'root') {
      if (!windowState.virtualized) {
        return (
          <div ref={gridRef} className="library-shelf-grid is-root-shelf">
            {rootSections.map((section) => (
              <div key={section.key} style={{ display: 'contents' }}>
                {showSectionHeads && (
                  <div className="library-shelf-group-head" style={{ gridColumn: '1 / -1' }}>
                    <span>{section.label}</span>
                    <small>{section.cards.length}</small>
                  </div>
                )}
                {section.cards.map((card) => (
                  <RootFolderCardItem
                    key={card.id}
                    card={card}
                    employee={card.employeeId ? props.employeesById.get(card.employeeId) : undefined}
                    sessionStore={sessionStore}
                    isSelected={props.selectedId === card.id}
                    onSelect={props.onSelectId}
                    onOpen={props.onOpenShelfCard}
                    onKeyDown={onRootKey}
                    onEditHost={props.onEditHost}
                    onHostPermissions={props.onHostPermissions}
                  />
                ))}
              </div>
            ))}
          </div>
        );
      }

      return (
        <div ref={gridRef} className="library-shelf-grid is-root-shelf is-root-virtualized">
          <div
            className="library-grid-spacer"
            hidden={windowState.topSpacerPx <= 0}
            style={{
              gridColumn: '1 / -1',
              height: windowState.topSpacerPx,
              display: windowState.topSpacerPx > 0 ? 'block' : 'none',
            }}
            aria-hidden="true"
          />
          {windowState.renderedRows.map(({ rowIndex, row }) => {
            if (row.kind === 'section-header') {
              return (
                <div
                  key={row.key}
                  ref={windowState.measureRow}
                  data-index={rowIndex}
                  className="library-shelf-group-head"
                  style={{ gridColumn: '1 / -1' }}
                >
                  <span>{row.label}</span>
                  <small>{row.count}</small>
                </div>
              );
            }
            return flatRootCards.slice(row.startIndex, row.endIndex).map((card, offsetInRow) => (
              <RootFolderCardItem
                key={card.id}
                card={card}
                virtualRowIndex={offsetInRow === 0 ? rowIndex : undefined}
                measureRef={offsetInRow === 0 ? windowState.measureRow : undefined}
                employee={card.employeeId ? props.employeesById.get(card.employeeId) : undefined}
                sessionStore={sessionStore}
                isSelected={props.selectedId === card.id}
                onSelect={props.onSelectId}
                onOpen={props.onOpenShelfCard}
                onKeyDown={onRootKey}
                onEditHost={props.onEditHost}
                onHostPermissions={props.onHostPermissions}
              />
            ));
          })}
          <div
            className="library-grid-spacer"
            hidden={windowState.bottomSpacerPx <= 0}
            style={{
              gridColumn: '1 / -1',
              height: windowState.bottomSpacerPx,
              display: windowState.bottomSpacerPx > 0 ? 'block' : 'none',
            }}
            aria-hidden="true"
          />
        </div>
      );
    }

    const renderSubfolderCard = (
      entry: (typeof props.folderEntries)[number],
      index: number,
      virtualRowIndex?: number,
      measureRef?: (node: Element | null) => void,
    ) => {
      const isDir = entry.directory;
      const resolved = resolveSubfolderEmployee(
        entry,
        props.employeesById,
        props.activeEmployeeInFolder,
        props.activeGroupInFolder,
      );
      const ownerEmp = resolved.employee;
      const hasOwnerAvatar = Boolean(
        isDir && (ownerEmp || entry.owner?.employee || entry.owner?.avatar),
      );
      const remoteHostForChip: RemoteHostChip | null =
        isDir && !hasOwnerAvatar && !entry.id.startsWith('published:') && entry.kind !== 'published'
          ? props.activeHostInFolder ??
            (entry.host?.kind === 'remote'
              ? props.cloudHosts.find((h) => h.id === entry.host?.id) ?? {
                  os: entry.host.os,
                  distribution: entry.host.distribution,
                  name: entry.host.name,
                }
              : null)
          : null;

      return (
        <SubfolderEntryCardItem
          key={entry.id}
          entry={entry}
          index={index}
          virtualRowIndex={virtualRowIndex}
          measureRef={measureRef}
          isSelected={props.selectedId === entry.id}
          ownerEmp={ownerEmp}
          isMemberSubfolder={resolved.isMemberSubfolder}
          remoteHostForChip={remoteHostForChip}
          lastFolderNavAtRef={props.lastFolderNavAtRef}
          onSelect={props.onSelectId}
          onOpenEntry={props.onOpenEntry}
          onQuickLookEntry={props.onQuickLookEntry}
          onKeyDown={onEntryKey}
          onRenameEntry={props.onRenameEntry}
          onTrashEntry={props.onTrashEntry}
          showToast={props.showToast}
        />
      );
    };

    return (
      <div
        ref={gridRef}
        className={`library-shelf-grid${windowState.virtualized ? ' is-virtualized' : ''}`}
        aria-busy={props.folderLoading || undefined}
        style={
          props.folderLoading && props.folderEntries.length > 0
            ? { opacity: 0.58, transition: 'opacity 120ms ease' }
            : undefined
        }
        onClickCapture={(e) => {
          const target = e.target as HTMLElement | null;
          if (!target || target.closest('.library-card-actions')) return;
          const fileCard = target.closest<HTMLElement>('.library-file-card[data-nav-id]');
          if (!fileCard) return;
          const entryId = fileCard.dataset.navId;
          if (!entryId) return;
          // Single-click selects and focuses the file card so Space triggers Quick Look immediately;
          // double-click (dblclick) and Enter open the full LibraryFileInspector.
          e.stopPropagation();
          props.onSelectId(entryId);
          if (document.activeElement !== fileCard) {
            fileCard.focus({ preventScroll: true });
          }
        }}
      >
        <div
          className="library-grid-spacer"
          hidden={windowState.topSpacerPx <= 0}
          style={{
            gridColumn: '1 / -1',
            height: windowState.topSpacerPx,
            display: windowState.topSpacerPx > 0 ? 'block' : 'none',
          }}
          aria-hidden="true"
        />
        {windowState.virtualized
          ? windowState.renderedRows.map(({ rowIndex, row }) => {
              if (row.kind !== 'items') return null;
              return props.folderEntries
                .slice(row.startIndex, row.endIndex)
                .map((entry, offsetInRow) =>
                  renderSubfolderCard(
                    entry,
                    row.startIndex + offsetInRow,
                    offsetInRow === 0 ? rowIndex : undefined,
                    offsetInRow === 0 ? windowState.measureRow : undefined,
                  ),
                );
            })
          : props.folderEntries.map((entry, idx) => renderSubfolderCard(entry, idx))}
        <div
          className="library-grid-spacer"
          hidden={windowState.bottomSpacerPx <= 0}
          style={{
            gridColumn: '1 / -1',
            height: windowState.bottomSpacerPx,
            display: windowState.bottomSpacerPx > 0 ? 'block' : 'none',
          }}
          aria-hidden="true"
        />
      </div>
    );
  }),
);
