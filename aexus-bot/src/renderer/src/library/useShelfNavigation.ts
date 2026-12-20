import { useImperativeHandle, useLayoutEffect, useMemo, useRef } from 'react';
import type { AssetNode } from '../../../shared/asset-schema';
import type { ChatGroupView } from '../../../shared/chat-groups';
import type { CloudHost } from '../../../shared/remote';
import type { Store } from '../../../shared/types';
import type { LibraryViewMode, ShowToastFn } from './libraryTypes';
import type { ShelfFolderCard } from './libraryViewModel';
import { useLibraryWindow, type LibraryGridSection } from './useLibraryWindow';

type Employee = Store['sessions'][number];
type Selection = {
  employeesById: Map<string, Employee>;
  selectedId: string | null;
  onSelectId: (id: string) => void;
};
export type ShelfRoot = Selection & {
  mode: 'root';
  displayedRootCards: ShelfFolderCard[];
  onOpenShelfCard: (card: ShelfFolderCard) => void;
  onEditHost: (host: CloudHost) => void;
  onHostPermissions: (host: CloudHost) => void;
};
export type ShelfDirectory = Selection & {
  mode: 'subfolder';
  folderEntries: AssetNode[];
  folderLoading: boolean;
  activeEmployeeInFolder: Employee | null;
  activeGroupInFolder?: ChatGroupView | null;
  lastFolderNavAtRef: React.MutableRefObject<number>;
  onOpenEntry: (entry: AssetNode) => void;
  onQuickLookEntry: (entry: AssetNode) => void;
  onRenameEntry: (entry: AssetNode) => void;
  onTrashEntry: (entry: AssetNode) => void;
  showToast: ShowToastFn;
};
export type ShelfHandle = { scrollToEntryId: (id: string) => void };

export type ShelfRootSection = {
  key: string;
  label: string;
  cards: ShelfFolderCard[];
};

export function useShelfNavigation(
  props: ShelfRoot | ShelfDirectory,
  ref: React.ForwardedRef<ShelfHandle>,
  mode: LibraryViewMode,
  content: React.RefObject<HTMLElement | null>,
  scroll: React.RefObject<HTMLDivElement | null> | undefined,
  sections?: ReadonlyArray<ShelfRootSection>,
  showSectionHeaders = false,
) {
  const directory = props.mode === 'subfolder';
  const entries: readonly { id: string }[] = useMemo(
    () =>
      directory
        ? props.folderEntries
        : sections?.flatMap((section) => section.cards) ?? props.displayedRootCards,
    [directory, directory ? props.folderEntries : props.displayedRootCards, sections],
  );
  const itemKeys = useMemo(() => entries.map((entry) => entry.id), [entries]);
  const gridSections = useMemo<LibraryGridSection[] | undefined>(
    () =>
      !directory && mode === 'grid' && sections
        ? sections.map((sec) => ({ key: sec.key, label: sec.label, count: sec.cards.length }))
        : undefined,
    [directory, mode, sections],
  );
  const sessionStore = useMemo(
    () => ({ sessions: [...props.employeesById.values()] }),
    [props.employeesById],
  );
  const windowState = useLibraryWindow({
    enabled: true,
    itemCount: entries.length,
    itemKeys,
    viewMode: mode,
    isRootGrid: !directory && mode === 'grid',
    sections: gridSections,
    showSectionHeaders,
    scrollContainerRef: scroll,
    contentRef: content,
  });
  const pending = useRef<string | null>(null);

  // A virtual row may mount on the next commit. A regular row is already in the
  // DOM, but can be far outside the viewport after paging through Quick Look.
  function focusPending() {
    if (!pending.current) return;
    const node = content.current?.querySelector<HTMLElement>(
      `[data-nav-id="${CSS.escape(pending.current)}"]`,
    );
    if (!node) return;
    pending.current = null;
    if (!windowState.virtualized) node.scrollIntoView({ block: 'nearest' });
    node.focus({ preventScroll: true });
  }
  function reveal(index: number) {
    if (!entries[index]) return;
    pending.current = entries[index].id;
    windowState.ensureIndexVisible(index);
    focusPending();
  }
  useLayoutEffect(focusPending);
  useImperativeHandle(ref, () => ({
    scrollToEntryId: (id) => reveal(entries.findIndex((entry) => entry.id === id)),
  }));

  function move(event: React.KeyboardEvent, index: number) {
    const key = event.key;
    const horizontal = key === 'ArrowRight' || key === 'ArrowLeft';
    const vertical = key === 'ArrowDown' || key === 'ArrowUp';
    if (index < 0 || !(vertical || (horizontal && mode === 'grid') || key === 'Home' || key === 'End')) {
      return;
    }
    event.preventDefault();
    const last = entries.length - 1;
    const direction = key === 'ArrowRight' || key === 'ArrowDown' ? 1 : -1;
    let next = index;
    if (key === 'Home') next = 0;
    else if (key === 'End') next = last;
    else if (mode === 'list' || horizontal) next += direction;
    else {
      if (!content.current) return;
      const cols = windowState.virtualized
        ? windowState.columns
        : Math.max(1, getComputedStyle(content.current).gridTemplateColumns.trim().split(/\s+/).length);
      // Whole directories are one continuous grid. Root sections start on a
      // fresh row, even when the preceding section ended with a partial row.
      let start = 0;
      let group = 0;
      while (sections && group < sections.length && index >= start + sections[group].cards.length) {
        start += sections[group++].cards.length;
      }
      const length = sections && sections[group] ? sections[group].cards.length : entries.length;
      const column = (index - start) % cols;
      const targetRow = index - column + direction * cols;
      if (targetRow >= start + length) {
        if (!sections?.[group + 1]) return;
        next = start + length + Math.min(column, sections[group + 1].cards.length - 1);
      } else if (targetRow < start) {
        if (!sections?.[group - 1]) return;
        const lastRowSize = ((sections[group - 1].cards.length - 1) % cols) + 1;
        next = Math.min(start - 1, start - lastRowSize + column);
      } else {
        next = Math.min(targetRow + column, start + length - 1);
      }
    }
    if (next !== index && entries[next]) {
      props.onSelectId(entries[next].id);
      reveal(next);
    }
  }

  function onRootKey(event: React.KeyboardEvent<HTMLElement>, card: ShelfFolderCard) {
    if (directory || event.target !== event.currentTarget) return;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      props.onOpenShelfCard(card);
    } else {
      const idx = entries.indexOf(card);
      move(event, idx >= 0 ? idx : entries.findIndex((entry) => entry.id === card.id));
    }
  }
  function onEntryKey(event: React.KeyboardEvent<HTMLElement>, entry: AssetNode, index: number) {
    if (!directory || event.target !== event.currentTarget) return;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      if (event.key === ' ' && !entry.directory) props.onQuickLookEntry(entry);
      else props.onOpenEntry(entry);
    } else move(event, index);
  }

  return { windowState, sessionStore, onEntryKey, onRootKey };
}
