import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import type { LibraryViewMode } from './libraryTypes';

export const LIBRARY_VIRTUALIZE_THRESHOLD = 48;

const SUBFOLDER_GRID_CARD_MIN_WIDTH = 184;
const ROOT_GRID_CARD_MIN_WIDTH = 262;
const GRID_GAP = 12;
const SUBFOLDER_GRID_ROW_HEIGHT = 260;
const ROOT_GRID_ROW_HEIGHT_ESTIMATE = 96;
const SECTION_HEADER_HEIGHT_ESTIMATE = 36;
const GRID_TOP_SCROLL_GUARD = 78;
const GRID_OVERSCAN_ROWS = 5;

const LIST_ROW_HEIGHT_FALLBACK = 41;
const LIST_HEADER_HEIGHT = 33;
const LIST_OVERSCAN_ROWS = 10;

export type LibraryGridSection = {
  key: string;
  label: string;
  count: number;
};

export type LibraryVirtualRow =
  | {
      kind: 'section-header';
      key: string;
      sectionKey: string;
      label: string;
      count: number;
    }
  | {
      kind: 'items';
      key: string;
      startIndex: number;
      endIndex: number;
    };

export type RenderedLibraryVirtualRow = {
  rowIndex: number;
  row: LibraryVirtualRow;
};

export type LibraryWindowState = {
  virtualized: boolean;
  columns: number;
  startIndex: number;
  endIndex: number;
  topSpacerPx: number;
  bottomSpacerPx: number;
  renderedRows: readonly RenderedLibraryVirtualRow[];
  measureRow: (node: Element | null) => void;
  ensureIndexVisible: (index: number) => void;
};

function resolveGridColumns(contentEl: HTMLElement, minCardWidth: number): number | null {
  const width = contentEl.clientWidth;
  if (width <= 0) return null;
  if (typeof getComputedStyle === 'function') {
    const template = getComputedStyle(contentEl).gridTemplateColumns.trim();
    if (template && template !== 'none') {
      const tracks = template.split(/\s+/).filter(Boolean);
      if (tracks.length > 0 && tracks.every((token) => token.endsWith('px'))) {
        return tracks.length;
      }
    }
  }
  return Math.max(1, Math.floor((width + GRID_GAP) / (minCardWidth + GRID_GAP)));
}

function computeOffsetInScrollContainer(
  contentEl: HTMLElement,
  scrollEl: HTMLElement | null,
): number {
  if (scrollEl) {
    const contentRect = contentEl.getBoundingClientRect();
    const scrollRect = scrollEl.getBoundingClientRect();
    if (contentRect.width > 0 || contentRect.height > 0 || scrollRect.height > 0) {
      return Math.max(
        0,
        Math.round(contentRect.top - scrollRect.top - scrollEl.clientTop + scrollEl.scrollTop),
      );
    }
  }
  return Math.max(0, contentEl.offsetTop);
}

export function useLibraryWindow({
  enabled,
  itemCount,
  itemKeys,
  viewMode,
  isRootGrid = false,
  sections,
  showSectionHeaders = false,
  scrollContainerRef,
  contentRef,
}: {
  enabled: boolean;
  itemCount: number;
  itemKeys?: readonly string[];
  viewMode: LibraryViewMode;
  isRootGrid?: boolean;
  sections?: readonly LibraryGridSection[];
  showSectionHeaders?: boolean;
  scrollContainerRef?: React.RefObject<HTMLDivElement | null>;
  contentRef: React.RefObject<HTMLElement | null>;
}): LibraryWindowState {
  const virtualized = enabled && itemCount > LIBRARY_VIRTUALIZE_THRESHOLD;

  const [columns, setColumns] = useState(isRootGrid ? 3 : 4);
  const [listHeaderHeight, setListHeaderHeight] = useState(LIST_HEADER_HEIGHT);
  const [scrollMargin, setScrollMargin] = useState(
    viewMode === 'grid' ? 88 : LIST_HEADER_HEIGHT,
  );

  const minCardWidth = isRootGrid ? ROOT_GRID_CARD_MIN_WIDTH : SUBFOLDER_GRID_CARD_MIN_WIDTH;

  const measureGeometry = useCallback(() => {
    const contentEl = contentRef.current;
    if (!contentEl) return;
    const scrollEl = scrollContainerRef?.current ?? null;
    if (viewMode === 'grid') {
      const nextCols = resolveGridColumns(contentEl, minCardWidth);
      if (nextCols !== null) {
        setColumns((prev) => (prev === nextCols ? prev : nextCols));
      }
      const nextOffset = computeOffsetInScrollContainer(contentEl, scrollEl);
      setScrollMargin((prev) => (prev === nextOffset ? prev : nextOffset));
    } else {
      const thead = contentEl.querySelector('thead');
      const rawHead = thead ? Math.round(thead.getBoundingClientRect().height) : 0;
      const nextHead = rawHead >= 20 && rawHead <= 80 ? rawHead : LIST_HEADER_HEIGHT;
      const tableOffset = computeOffsetInScrollContainer(contentEl, scrollEl);
      const nextMargin = tableOffset + nextHead;
      setListHeaderHeight((prev) => (prev === nextHead ? prev : nextHead));
      setScrollMargin((prev) => (prev === nextMargin ? prev : nextMargin));
    }
  }, [contentRef, minCardWidth, scrollContainerRef, viewMode]);

  useLayoutEffect(() => {
    if (!enabled) return;
    measureGeometry();
  }, [enabled, itemCount, measureGeometry, viewMode]);

  useEffect(() => {
    if (!enabled || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      measureGeometry();
    });
    if (scrollContainerRef?.current) ro.observe(scrollContainerRef.current);
    if (contentRef.current) ro.observe(contentRef.current);
    return () => ro.disconnect();
  }, [contentRef, enabled, measureGeometry, scrollContainerRef, viewMode]);

  const effectiveCols = viewMode === 'grid' ? Math.max(1, columns) : 1;

  const { virtualRows, entryToRow } = useMemo(() => {
    if (!virtualized || itemCount <= 0) {
      return {
        virtualRows: [] as LibraryVirtualRow[],
        entryToRow: new Int32Array(0),
      };
    }

    const rows: LibraryVirtualRow[] = [];
    const mapping = new Int32Array(itemCount);

    if (viewMode === 'list') {
      for (let i = 0; i < itemCount; i += 1) {
        rows.push({
          kind: 'items',
          key: `list:${itemKeys?.[i] ?? i}`,
          startIndex: i,
          endIndex: i + 1,
        });
        mapping[i] = i;
      }
      return { virtualRows: rows, entryToRow: mapping };
    }

    if (sections && sections.length > 0) {
      let cursor = 0;
      for (const sec of sections) {
        if (sec.count <= 0) continue;
        if (showSectionHeaders) {
          rows.push({
            kind: 'section-header',
            key: `head:${sec.key}`,
            sectionKey: sec.key,
            label: sec.label,
            count: sec.count,
          });
        }
        for (let offset = 0; offset < sec.count; offset += effectiveCols) {
          const start = cursor + offset;
          const end = Math.min(itemCount, cursor + Math.min(sec.count, offset + effectiveCols));
          const rowIdx = rows.length;
          const leadKey = itemKeys?.[start] ?? start;
          rows.push({
            kind: 'items',
            key: `sec:${sec.key}:${leadKey}:${effectiveCols}`,
            startIndex: start,
            endIndex: end,
          });
          for (let k = start; k < end; k += 1) {
            mapping[k] = rowIdx;
          }
        }
        cursor += sec.count;
      }
      return { virtualRows: rows, entryToRow: mapping };
    }

    const gridRowCount = Math.ceil(itemCount / effectiveCols);
    for (let r = 0; r < gridRowCount; r += 1) {
      const start = r * effectiveCols;
      const end = Math.min(itemCount, start + effectiveCols);
      const leadKey = itemKeys?.[start] ?? start;
      rows.push({
        kind: 'items',
        key: `grid:${leadKey}:${effectiveCols}`,
        startIndex: start,
        endIndex: end,
      });
      for (let k = start; k < end; k += 1) {
        mapping[k] = r;
      }
    }
    return { virtualRows: rows, entryToRow: mapping };
  }, [effectiveCols, itemCount, itemKeys, sections, showSectionHeaders, viewMode, virtualized]);

  const rowCount = virtualRows.length;
  const defaultCardRowHeight = isRootGrid
    ? ROOT_GRID_ROW_HEIGHT_ESTIMATE
    : SUBFOLDER_GRID_ROW_HEIGHT;
  const gap = viewMode === 'grid' ? GRID_GAP : 0;
  const overscan = viewMode === 'grid' ? GRID_OVERSCAN_ROWS : LIST_OVERSCAN_ROWS;
  const scrollPaddingStart = viewMode === 'list' ? listHeaderHeight : GRID_TOP_SCROLL_GUARD;

  const estimateRowSize = useCallback(
    (rowIdx: number) => {
      const row = virtualRows[rowIdx];
      if (row?.kind === 'section-header') return SECTION_HEADER_HEIGHT_ESTIMATE;
      return viewMode === 'grid' ? defaultCardRowHeight : LIST_ROW_HEIGHT_FALLBACK;
    },
    [defaultCardRowHeight, viewMode, virtualRows],
  );

  const getItemKey = useCallback(
    (rowIdx: number) => virtualRows[rowIdx]?.key ?? rowIdx,
    [virtualRows],
  );

  const virtualizer = useVirtualizer({
    count: rowCount,
    getScrollElement: () => scrollContainerRef?.current ?? null,
    estimateSize: estimateRowSize,
    getItemKey,
    gap,
    overscan,
    scrollMargin,
    scrollPaddingStart,
    scrollPaddingEnd: 8,
    enabled: virtualized,
  });

  const virtualizerRef = useRef(virtualizer);
  virtualizerRef.current = virtualizer;

  useEffect(() => {
    if (virtualized) {
      virtualizerRef.current.measure();
    }
  }, [virtualized, scrollMargin, effectiveCols]);

  const measureRow = useCallback((node: Element | null) => {
    virtualizerRef.current.measureElement(node);
  }, []);

  const ensureIndexVisible = useCallback(
    (index: number) => {
      if (!virtualized || itemCount <= 0 || rowCount <= 0) return;
      const clamped = Math.max(0, Math.min(itemCount - 1, index));
      let targetRow = entryToRow[clamped] ?? 0;
      if (clamped === 0 && targetRow === 1 && virtualRows[0]?.kind === 'section-header') {
        targetRow = 0;
      }
      virtualizerRef.current.scrollToIndex(targetRow, { align: 'auto' });
    },
    [entryToRow, itemCount, rowCount, virtualRows, virtualized],
  );

  const virtualItems = virtualized ? virtualizer.getVirtualItems() : [];
  const totalSize = virtualized ? virtualizer.getTotalSize() : 0;

  return useMemo<LibraryWindowState>(() => {
    if (!virtualized || rowCount === 0) {
      return {
        virtualized: false,
        columns: effectiveCols,
        startIndex: 0,
        endIndex: itemCount,
        topSpacerPx: 0,
        bottomSpacerPx: 0,
        renderedRows: [],
        measureRow,
        ensureIndexVisible,
      };
    }

    if (virtualItems.length === 0) {
      const fallbackEndRow = Math.min(rowCount, overscan * 2 + 8);
      const renderedRows: RenderedLibraryVirtualRow[] = [];
      let startIndex = itemCount;
      let endIndex = 0;
      for (let i = 0; i < fallbackEndRow; i += 1) {
        const row = virtualRows[i];
        renderedRows.push({ rowIndex: i, row });
        if (row.kind === 'items') {
          startIndex = Math.min(startIndex, row.startIndex);
          endIndex = Math.max(endIndex, row.endIndex);
        }
      }
      if (startIndex > endIndex) startIndex = 0;

      let bottomHeight = 0;
      for (let i = fallbackEndRow; i < rowCount; i += 1) {
        bottomHeight += estimateRowSize(i);
        if (i < rowCount - 1) bottomHeight += gap;
      }

      return {
        virtualized: true,
        columns: effectiveCols,
        startIndex,
        endIndex,
        topSpacerPx: 0,
        bottomSpacerPx: Math.max(0, bottomHeight),
        renderedRows,
        measureRow,
        ensureIndexVisible,
      };
    }

    const renderedRows: RenderedLibraryVirtualRow[] = [];
    let startIndex = itemCount;
    let endIndex = 0;
    for (const vi of virtualItems) {
      const row = virtualRows[vi.index];
      if (!row) continue;
      renderedRows.push({ rowIndex: vi.index, row });
      if (row.kind === 'items') {
        startIndex = Math.min(startIndex, row.startIndex);
        endIndex = Math.max(endIndex, row.endIndex);
      }
    }
    if (startIndex > endIndex) {
      startIndex = 0;
      endIndex = 0;
    }

    const firstRow = virtualItems[0];
    const lastRow = virtualItems[virtualItems.length - 1];
    const startRow = Math.max(0, firstRow.index);
    const endRow = Math.min(rowCount, lastRow.index + 1);

    const rawTop = Math.max(0, firstRow.start - scrollMargin);
    const rawBottom = Math.max(0, totalSize - (lastRow.end - scrollMargin));
    const topSpacerPx =
      startRow > 0
        ? viewMode === 'grid'
          ? Math.max(0, rawTop - GRID_GAP)
          : rawTop
        : 0;
    const bottomSpacerPx =
      endRow < rowCount
        ? viewMode === 'grid'
          ? Math.max(0, rawBottom - GRID_GAP)
          : rawBottom
        : 0;

    return {
      virtualized: true,
      columns: effectiveCols,
      startIndex,
      endIndex,
      topSpacerPx,
      bottomSpacerPx,
      renderedRows,
      measureRow,
      ensureIndexVisible,
    };
  }, [
    effectiveCols,
    ensureIndexVisible,
    estimateRowSize,
    gap,
    itemCount,
    measureRow,
    overscan,
    rowCount,
    scrollMargin,
    totalSize,
    viewMode,
    virtualItems,
    virtualRows,
    virtualized,
  ]);
}
