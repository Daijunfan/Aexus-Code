import { forwardRef, memo, useEffect, useImperativeHandle, useRef, useState } from 'react';
import type {
  LibrarySearchDomain,
  LibrarySearchItem,
  LibrarySearchResponse,
} from '../../../shared/library-api';
import type { CloudHost } from '../../../shared/remote';
import { Icon } from '../components/Icon';
import { lt, useI18n } from './libraryText';
import {
  englishCount,
  highlightMatches,
  localizedSearchDomain,
  localizedSearchSubtitle,
  localizedSearchTitle,
  renderHostOSIcon,
} from './libraryViewModel';

export type LibrarySearchResultsHandle = {
  moveSelection: (delta: 1 | -1) => void;
  openActive: () => void;
  resetSelection: () => void;
};

export type LibrarySearchResultsProps = {
  searchQuery: string;
  searchDomain: 'all' | LibrarySearchDomain;
  searchResult: LibrarySearchResponse | null;
  searching: boolean;
  cloudHosts: CloudHost[];
  onDomainChange: (domain: 'all' | LibrarySearchDomain) => void;
  onOpenHit: (hit: LibrarySearchItem) => void;
  onClearSearch: () => void;
};

export const LibrarySearchResults = memo(
  forwardRef<LibrarySearchResultsHandle, LibrarySearchResultsProps>(function LibrarySearchResults(
    {
      searchQuery,
      searchDomain,
      searchResult,
      searching,
      cloudHosts,
      onDomainChange,
      onOpenHit,
      onClearSearch,
    },
    ref,
  ) {
    useI18n();
    const [activeSearchIndex, setActiveSearchIndex] = useState(0);
    const activeIndexRef = useRef(0);
    activeIndexRef.current = activeSearchIndex;
    const resultsRef = useRef<HTMLDivElement | null>(null);

    useEffect(() => {
      setActiveSearchIndex(0);
    }, [searchQuery, searchDomain]);

    useImperativeHandle(
      ref,
      () => ({
        moveSelection(delta: 1 | -1) {
          const items = searchResult?.items ?? [];
          if (!items.length) return;
          const nextIndex = (activeIndexRef.current + delta + items.length) % items.length;
          setActiveSearchIndex(nextIndex);
          window.requestAnimationFrame(() => {
            resultsRef.current
              ?.querySelectorAll<HTMLElement>('.library-search-hit')
              [nextIndex]?.scrollIntoView({ block: 'nearest' });
          });
        },
        openActive() {
          const items = searchResult?.items ?? [];
          if (!items.length) return;
          const hit = items[Math.min(activeIndexRef.current, items.length - 1)];
          if (hit) onOpenHit(hit);
        },
        resetSelection() {
          setActiveSearchIndex(0);
        },
      }),
      [onOpenHit, searchResult],
    );

    const items = searchResult?.items ?? [];

    return (
      <div ref={resultsRef} className="library-search-results">
        <div className="library-search-results-head">
          <h2>
            {lt(`Search results for "${searchQuery.trim()}"`, `「${searchQuery.trim()}」的跨空间搜索结果`)}
          </h2>
          <span>
            {searching
              ? lt('Searching…', '搜索中…')
              : lt(
                  englishCount(searchResult?.total ?? 0, 'match', 'matches'),
                  `共 ${searchResult?.total ?? 0} 条结果`,
                )}
          </span>
        </div>

        <div className="library-domain-filter-pills">
          {(
            [
              ['all', lt('All', '全部')],
              ['files', lt('Files', '文件名')],
              ['content', lt('Full Text', '全文内容')],
              ['conversations', lt('Conversations', '会话记录')],
              ['hosts', lt('Cloud Hosts', '云主机')],
            ] as Array<['all' | LibrarySearchDomain, string]>
          ).map(([dom, label]) => {
            const count =
              dom === 'all'
                ? searchResult?.total
                : searchResult?.countsByDomain?.[dom as LibrarySearchDomain];
            return (
              <button
                key={dom}
                type="button"
                className={`library-domain-pill${searchDomain === dom ? ' is-active' : ''}`}
                onClick={() => onDomainChange(dom)}
              >
                <span>{label}</span>
                {count !== undefined && <small>{count}</small>}
              </button>
            );
          })}
        </div>

        {items.map((item, index) => {
          const subtitle = localizedSearchSubtitle(item.subtitle);
          const snippet = item.snippet === item.title ? '' : item.snippet;
          const detail = item.domain === 'conversations'
            ? [subtitle, snippet].filter(Boolean).join(' · ')
            : item.snippet || subtitle;
          const hitHost = item.hostId ? cloudHosts.find((h) => h.id === item.hostId) : undefined;
          return (
            <button
              key={item.id}
              type="button"
              className={`library-search-hit${index === activeSearchIndex ? ' is-active' : ''}`}
              data-search-domain={item.domain}
              aria-selected={index === activeSearchIndex}
              onMouseEnter={() => setActiveSearchIndex(index)}
              onClick={() => onOpenHit(item)}
            >
              <span className="library-search-hit-icon">
                {hitHost ? (
                  renderHostOSIcon(hitHost)
                ) : (
                  <Icon
                    name={
                      item.domain === 'hosts'
                        ? 'server-environment'
                        : item.domain === 'conversations'
                          ? 'comment-discussion'
                          : 'file'
                    }
                  />
                )}
              </span>
              <span className="library-search-hit-body">
                <strong className="library-search-hit-title">
                  {highlightMatches(localizedSearchTitle(item.title), searchQuery)}
                </strong>
                <span className="library-search-hit-snippet">
                  {highlightMatches(detail, searchQuery)}
                </span>
              </span>
              <span className="library-search-hit-meta">
                <span className="library-search-hit-domain">{localizedSearchDomain(item.domain)}</span>
              </span>
            </button>
          );
        })}

        {!searching && searchResult && items.length === 0 && (
          <div className="library-search-empty library-empty-state">
            <span className="library-empty-icon" aria-hidden="true">
              <Icon name="search" />
            </span>
            <strong>{lt('No matching results', '未找到匹配内容')}</strong>
            <span>
              {lt(
                `Nothing matched "${searchQuery.trim()}". Try another keyword or switch domains.`,
                `没有与「${searchQuery.trim()}」匹配的内容，请尝试其他关键词或切换搜索范围。`,
              )}
            </span>
            <div className="library-empty-actions">
              {searchDomain !== 'all' && (
                <button
                  type="button"
                  className="library-topbar-action"
                  onClick={() => onDomainChange('all')}
                >
                  {lt('Search All Domains', '在全部范围中搜索')}
                </button>
              )}
              <button
                type="button"
                className="library-topbar-action"
                onClick={onClearSearch}
              >
                {lt('Clear Search', '清空搜索')}
              </button>
            </div>
          </div>
        )}
      </div>
    );
  }),
);
