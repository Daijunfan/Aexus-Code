import { forwardRef, memo, useRef } from 'react';
import { ChevronDown, ChevronUp } from 'lucide-react';
import { RootFolderRowItem, SubfolderEntryRowItem } from './LibraryShelfItems';
import { lt, useI18n } from './libraryText';
import type { FolderSort, FolderSortDir } from './libraryTypes';
import { resolveSubfolderEmployee } from './libraryViewModel';
import {
  useShelfNavigation,
  type ShelfDirectory,
  type ShelfHandle,
  type ShelfRoot,
} from './useShelfNavigation';

export type LibraryListTableHandle = ShelfHandle;
export type LibraryListTableProps =
  | (ShelfRoot & {
      listScrollRef: React.RefObject<HTMLDivElement | null>;
    })
  | (ShelfDirectory & {
      folderSort: FolderSort;
      folderSortDir: FolderSortDir;
      listScrollRef: React.RefObject<HTMLDivElement | null>;
      onHeaderSort: (sort: FolderSort) => void;
    });

export const LibraryListTable = memo(
  forwardRef<LibraryListTableHandle, LibraryListTableProps>(function LibraryListTable(props, ref) {
    useI18n();
    const tableRef = useRef<HTMLTableElement | null>(null);
    const { windowState, sessionStore, onEntryKey, onRootKey } = useShelfNavigation(
      props,
      ref,
      'list',
      tableRef,
      props.listScrollRef,
    );

    if (props.mode === 'root') {
      const visibleCards = windowState.virtualized
        ? props.displayedRootCards.slice(windowState.startIndex, windowState.endIndex)
        : props.displayedRootCards;

      return (
        <div ref={props.listScrollRef} className="library-list-scroll" style={{ padding: 0 }}>
          <table
            ref={tableRef}
            className={`library-list-table${windowState.virtualized ? ' is-virtualized' : ''}`}
          >
            <thead>
              <tr>
                <th>{lt('Name', '名称')}</th>
                <th>{lt('Kind', '类别')}</th>
                <th>{lt('Details', '详情')}</th>
                <th className="is-numeric">{lt('Items', '数量')}</th>
                <th className="is-numeric">{lt('Actions', '操作')}</th>
              </tr>
            </thead>
            <tbody>
              <tr
                className="library-list-spacer"
                hidden={windowState.topSpacerPx <= 0}
                style={windowState.topSpacerPx > 0 ? undefined : { display: 'none' }}
                aria-hidden="true"
              >
                <td colSpan={5} style={{ height: windowState.topSpacerPx }} />
              </tr>
              {visibleCards.map((card, offset) => {
                const rowIndex = windowState.startIndex + offset;
                return (
                  <RootFolderRowItem
                    key={card.id}
                    card={card}
                    virtualRowIndex={windowState.virtualized ? rowIndex : undefined}
                    measureRef={windowState.virtualized ? windowState.measureRow : undefined}
                    employee={card.employeeId ? props.employeesById.get(card.employeeId) : undefined}
                    sessionStore={sessionStore}
                    isSelected={props.selectedId === card.id}
                    onSelect={props.onSelectId}
                    onOpen={props.onOpenShelfCard}
                    onKeyDown={onRootKey}
                    onEditHost={props.onEditHost}
                    onHostPermissions={props.onHostPermissions}
                  />
                );
              })}
              <tr
                className="library-list-spacer"
                hidden={windowState.bottomSpacerPx <= 0}
                style={windowState.bottomSpacerPx > 0 ? undefined : { display: 'none' }}
                aria-hidden="true"
              >
                <td colSpan={5} style={{ height: windowState.bottomSpacerPx }} />
              </tr>
            </tbody>
          </table>
        </div>
      );
    }

    const sortHeader = (key: FolderSort, label: string) => {
      const active = props.folderSort === key;
      const ascending = props.folderSortDir === 'asc';
      return (
        <th
          className={key === 'name' ? undefined : 'is-numeric'}
          aria-sort={active ? (ascending ? 'ascending' : 'descending') : 'none'}
        >
          <button
            type="button"
            className={`library-sort-th${active ? ' is-active' : ''}`}
            data-sort-dir={active ? props.folderSortDir : undefined}
            onClick={() => props.onHeaderSort(key)}
          >
            <span>{label}</span>
            {active &&
              (ascending ? (
                <ChevronUp size={12} aria-hidden="true" />
              ) : (
                <ChevronDown size={12} aria-hidden="true" />
              ))}
          </button>
        </th>
      );
    };

    const visibleEntries = windowState.virtualized
      ? props.folderEntries.slice(windowState.startIndex, windowState.endIndex)
      : props.folderEntries;

    return (
      <div
        ref={props.listScrollRef}
        className="library-list-scroll"
        aria-busy={props.folderLoading || undefined}
        style={{
          padding: 0,
          ...(props.folderLoading && props.folderEntries.length > 0
            ? { opacity: 0.58, transition: 'opacity 120ms ease' }
            : {}),
        }}
      >
        <table
          ref={tableRef}
          className={`library-list-table${windowState.virtualized ? ' is-virtualized' : ''}`}
        >
          <thead>
            <tr>
              {sortHeader('name', lt('Name', '名称'))}
              <th>{lt('Kind', '类型')}</th>
              {sortHeader('size', lt('Size', '大小'))}
              {sortHeader('modified', lt('Modified', '修改时间'))}
              <th className="is-numeric">{lt('Actions', '操作')}</th>
            </tr>
          </thead>
          <tbody>
            <tr
              className="library-list-spacer"
              hidden={windowState.topSpacerPx <= 0}
              style={windowState.topSpacerPx > 0 ? undefined : { display: 'none' }}
              aria-hidden="true"
            >
              <td colSpan={5} style={{ height: windowState.topSpacerPx }} />
            </tr>
            {visibleEntries.map((entry, offset) => {
              const index = windowState.startIndex + offset;
              const resolved = resolveSubfolderEmployee(
                entry,
                props.employeesById,
                props.activeEmployeeInFolder,
                props.activeGroupInFolder,
              );
              return (
                <SubfolderEntryRowItem
                  key={entry.id}
                  entry={entry}
                  index={index}
                  virtualRowIndex={windowState.virtualized ? index : undefined}
                  measureRef={windowState.virtualized ? windowState.measureRow : undefined}
                  isSelected={props.selectedId === entry.id}
                  ownerEmp={resolved.employee}
                  isMemberSubfolder={resolved.isMemberSubfolder}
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
            })}
            <tr
              className="library-list-spacer"
              hidden={windowState.bottomSpacerPx <= 0}
              style={windowState.bottomSpacerPx > 0 ? undefined : { display: 'none' }}
              aria-hidden="true"
            >
              <td colSpan={5} style={{ height: windowState.bottomSpacerPx }} />
            </tr>
          </tbody>
        </table>
      </div>
    );
  }),
);
