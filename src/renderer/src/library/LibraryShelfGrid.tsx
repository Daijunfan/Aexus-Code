import { forwardRef, memo, useCallback, useEffect, useImperativeHandle, useMemo, useRef } from 'react';
import type { AssetNode } from '../../../shared/asset-schema';
import type { ChatGroupView } from '../../../shared/chat-groups';
import type { CloudHost } from '../../../shared/remote';
import type { Store } from '../../../shared/types';
import { RootFolderCardItem, SubfolderEntryCardItem, type RemoteHostChip } from './LibraryShelfItems';
import { lt, useI18n } from './libraryText';
import type { ShowToastFn } from './libraryTypes';
import { resolveSubfolderEmployee, type ShelfFolderCard } from './libraryViewModel';
import { useLibraryWindow } from './useLibraryWindow';

type StoredSession = Store['sessions'][number];

export type LibraryShelfGridHandle = {
  scrollToEntryId: (id: string) => void;
};

export type LibraryShelfGridProps =
  | {
      mode: 'root';
      currentFolderId: string;
      displayedRootCards: ShelfFolderCard[];
      employeesById: Map<string, StoredSession>;
      selectedId: string | null;
      onSelectId: (id: string) => void;
      onOpenShelfCard: (card: ShelfFolderCard) => void;
      onEditHost: (host: CloudHost) => void;
      onHostPermissions: (host: CloudHost) => void;
    }
  | {
      mode: 'subfolder';
      folderEntries: AssetNode[];
      folderLoading: boolean;
      selectedId: string | null;
      activeEmployeeInFolder: StoredSession | null;
      activeGroupInFolder?: ChatGroupView | null;
      activeHostInFolder: CloudHost | null;
      cloudHosts: CloudHost[];
      employeesById: Map<string, StoredSession>;
      shelfScrollRef: React.RefObject<HTMLDivElement | null>;
      lastFolderNavAtRef: React.MutableRefObject<number>;
      onSelectId: (id: string) => void;
      onOpenEntry: (entry: AssetNode) => void;
      onQuickLookEntry: (entry: AssetNode) => void;
      onRenameEntry: (entry: AssetNode) => void;
      onTrashEntry: (entry: AssetNode) => void;
      showToast: ShowToastFn;
    };

function measureGridColumns(grid: Element | null): number {
  if (!grid || typeof getComputedStyle === 'undefined') return 1;
  const cols = getComputedStyle(grid).gridTemplateColumns.trim();
  if (!cols || cols === 'none') return 1;
  return Math.max(1, cols.split(/\s+/).length);
}

export const LibraryShelfGrid = memo(
  forwardRef<LibraryShelfGridHandle, LibraryShelfGridProps>(function LibraryShelfGrid(props, ref) {
    useI18n();
    const gridRef = useRef<HTMLDivElement | null>(null);
    const dummyScrollRef = useRef<HTMLDivElement | null>(null);
    const dummyTableRef = useRef<HTMLTableElement | null>(null);
    const pendingFocusIdRef = useRef<string | null>(null);

    const isSubfolder = props.mode === 'subfolder';
    const itemCount = isSubfolder ? props.folderEntries.length : props.displayedRootCards.length;
    const sessionStore = useMemo(
      () => ({ sessions: Array.from(props.employeesById.values()) }),
      [props.employeesById],
    );

    const windowState = useLibraryWindow({
      enabled: isSubfolder,
      itemCount,
      viewMode: 'grid',
      scrollContainerRef: isSubfolder ? props.shelfScrollRef : dummyScrollRef,
      gridRef,
      listTableRef: dummyTableRef,
    });

    const subfolderEntries = isSubfolder ? props.folderEntries : [];

    useEffect(() => {
      const targetId = pendingFocusIdRef.current;
      if (!targetId || !gridRef.current) return;
      const el = gridRef.current.querySelector<HTMLElement>(`[data-nav-id="${CSS.escape(targetId)}"]`);
      if (el) {
        pendingFocusIdRef.current = null;
        el.focus({ preventScroll: true });
      }
    }, [subfolderEntries, windowState.startIndex, windowState.endIndex, props.selectedId]);

    useImperativeHandle(
      ref,
      () => ({
        scrollToEntryId(id: string) {
          if (!isSubfolder) {
            const el = gridRef.current?.querySelector<HTMLElement>(`[data-nav-id="${CSS.escape(id)}"]`);
            el?.scrollIntoView({ block: 'nearest' });
            el?.focus({ preventScroll: true });
            return;
          }
          const idx = props.folderEntries.findIndex((entry) => entry.id === id);
          if (idx < 0) return;
          pendingFocusIdRef.current = id;
          windowState.ensureIndexVisible(idx);
          window.requestAnimationFrame(() => {
            const el = gridRef.current?.querySelector<HTMLElement>(`[data-nav-id="${CSS.escape(id)}"]`);
            if (el) {
              pendingFocusIdRef.current = null;
              el.focus({ preventScroll: true });
            }
          });
        },
      }),
      [isSubfolder, props, windowState],
    );

    const rootSections = useMemo(() => {
      if (props.mode !== 'root') return [];
      if (props.currentFolderId !== 'root') {
        return [{ key: props.currentFolderId, label: '', cards: props.displayedRootCards }];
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
          cards: props.displayedRootCards.filter((c) => c.section === def.key),
        }))
        .filter((sec) => sec.cards.length > 0);
    }, [props]);

    const handleRootKeyDown = useCallback(
      (e: React.KeyboardEvent<HTMLDivElement>, card: ShelfFolderCard) => {
        if (props.mode !== 'root' || e.target !== e.currentTarget) return;
        const key = e.key;
        if (key === 'Enter' || key === ' ') {
          e.preventDefault();
          props.onOpenShelfCard(card);
          return;
        }
        if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(key)) {
          return;
        }
        const cards = props.displayedRootCards;
        const idx = cards.findIndex((c) => c.id === card.id);
        if (idx < 0 || !cards.length) return;
        const cols = measureGridColumns(gridRef.current);
        let nextIdx = idx;
        if (key === 'Home') nextIdx = 0;
        else if (key === 'End') nextIdx = cards.length - 1;
        else if (key === 'ArrowRight') nextIdx = Math.min(cards.length - 1, idx + 1);
        else if (key === 'ArrowLeft') nextIdx = Math.max(0, idx - 1);
        else {
          // Section-aware O(1) row jump without per-card getBoundingClientRect()
          const flatBySection: ShelfFolderCard[][] = rootSections.map((s) => s.cards);
          let secIdx = 0;
          let posInSec = idx;
          for (let s = 0; s < flatBySection.length; s += 1) {
            const found = flatBySection[s].findIndex((c) => c.id === card.id);
            if (found >= 0) {
              secIdx = s;
              posInSec = found;
              break;
            }
          }
          const secCards = flatBySection[secIdx] ?? cards;
          const col = posInSec % cols;
          const row = Math.floor(posInSec / cols);
          if (key === 'ArrowDown') {
            const candidate = (row + 1) * cols + col;
            if (candidate < secCards.length) {
              nextIdx = cards.indexOf(secCards[candidate]);
            } else if (row + 1 < Math.ceil(secCards.length / cols)) {
              nextIdx = cards.indexOf(secCards[secCards.length - 1]);
            } else if (secIdx + 1 < flatBySection.length) {
              const nextSec = flatBySection[secIdx + 1];
              nextIdx = cards.indexOf(nextSec[Math.min(col, nextSec.length - 1)]);
            }
          } else {
            if (row > 0) {
              nextIdx = cards.indexOf(secCards[(row - 1) * cols + col]);
            } else if (secIdx > 0) {
              const prevSec = flatBySection[secIdx - 1];
              const lastRow = Math.floor((prevSec.length - 1) / cols);
              nextIdx = cards.indexOf(prevSec[Math.min(lastRow * cols + col, prevSec.length - 1)]);
            }
          }
        }
        e.preventDefault();
        const target = cards[nextIdx];
        if (target && target.id !== card.id) {
          const el = gridRef.current?.querySelector<HTMLElement>(
            `[data-nav-id="${CSS.escape(target.id)}"]`,
          );
          el?.focus();
          el?.scrollIntoView({ block: 'nearest' });
          props.onSelectId(target.id);
        }
      },
      [props, rootSections],
    );

    const handleSubfolderKeyDown = useCallback(
      (e: React.KeyboardEvent<HTMLDivElement>, entry: AssetNode, index: number) => {
        if (props.mode !== 'subfolder' || e.target !== e.currentTarget) return;
        const key = e.key;
        if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(key)) {
          const total = props.folderEntries.length;
          if (!total) return;
          const cols = windowState.virtualized
            ? Math.max(1, windowState.columns)
            : measureGridColumns(gridRef.current);
          let nextIdx = index;
          if (key === 'Home') nextIdx = 0;
          else if (key === 'End') nextIdx = total - 1;
          else if (key === 'ArrowRight') nextIdx = Math.min(total - 1, index + 1);
          else if (key === 'ArrowLeft') nextIdx = Math.max(0, index - 1);
          else if (key === 'ArrowDown') {
            if (Math.floor(index / cols) < Math.ceil(total / cols) - 1) {
              nextIdx = Math.min(total - 1, index + cols);
            }
          } else if (key === 'ArrowUp') {
            if (Math.floor(index / cols) > 0) {
              nextIdx = Math.max(0, index - cols);
            }
          }
          e.preventDefault();
          const target = props.folderEntries[nextIdx];
          if (target && target.id !== entry.id) {
            props.onSelectId(target.id);
            if (windowState.virtualized) {
              windowState.ensureIndexVisible(nextIdx);
              const el = gridRef.current?.querySelector<HTMLElement>(
                `[data-nav-id="${CSS.escape(target.id)}"]`,
              );
              if (el) {
                pendingFocusIdRef.current = null;
                el.focus({ preventScroll: true });
              } else {
                pendingFocusIdRef.current = target.id;
              }
            } else {
              const el = gridRef.current?.querySelector<HTMLElement>(
                `[data-nav-id="${CSS.escape(target.id)}"]`,
              );
              el?.focus();
              el?.scrollIntoView({ block: 'nearest' });
            }
          }
          return;
        }
        if (key === ' ' && !entry.directory) {
          e.preventDefault();
          props.onQuickLookEntry(entry);
          return;
        }
        if (key === 'Enter' || key === ' ') {
          e.preventDefault();
          props.onOpenEntry(entry);
        }
      },
      [props, windowState],
    );

    if (props.mode === 'root') {
      const showSectionHeads = props.currentFolderId === 'root' && rootSections.length > 1;
      return (
        <div ref={gridRef} className="library-shelf-grid">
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
                  onKeyDown={handleRootKeyDown}
                  onEditHost={props.onEditHost}
                  onHostPermissions={props.onHostPermissions}
                />
              ))}
            </div>
          ))}
        </div>
      );
    }

    const visibleEntries = windowState.virtualized
      ? props.folderEntries.slice(windowState.startIndex, windowState.endIndex)
      : props.folderEntries;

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
        {visibleEntries.map((entry, offset) => {
          const index = windowState.startIndex + offset;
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
              isSelected={props.selectedId === entry.id}
              ownerEmp={ownerEmp}
              isMemberSubfolder={resolved.isMemberSubfolder}
              remoteHostForChip={remoteHostForChip}
              lastFolderNavAtRef={props.lastFolderNavAtRef}
              onSelect={props.onSelectId}
              onOpenEntry={props.onOpenEntry}
              onQuickLookEntry={props.onQuickLookEntry}
              onKeyDown={handleSubfolderKeyDown}
              onRenameEntry={props.onRenameEntry}
              onTrashEntry={props.onTrashEntry}
              showToast={props.showToast}
            />
          );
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
  }),
);
