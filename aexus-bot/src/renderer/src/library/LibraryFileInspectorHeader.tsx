import type { RefObject } from 'react';
import {
  Code2,
  Eye,
  PanelLeftClose,
  PanelLeftOpen,
  RotateCcw,
  Save,
  WrapText,
} from 'lucide-react';
import { Icon } from '../components/Icon';
import { downloadFile, revealFile } from '../file-actions';
import { translate as uiText } from '../i18n';
import { lt, useI18n } from './libraryText';
import type { InspectTarget } from './libraryViewModel';

export function LibraryFileInspectorHeader({
  target, sidebarCollapsed, onToggleSidebar, parentTrail, parentFolderLabel,
  extBadge, canEditText, readOnly, saving, loading, dirty, stats,
  isMarkdown, markdownMode, softWrap, isMacPlatform, showReveal,
  progressTrackRef, progressFillRef, onBack, onSelectParentTrail,
  onToggleMarkdownMode, onToggleSoftWrap, onReload, onSave,
}: {
  target: InspectTarget; sidebarCollapsed: boolean; onToggleSidebar?: () => void;
  parentTrail?: Array<{ id: string; label: string }>; parentFolderLabel: string;
  extBadge: string; canEditText: boolean; readOnly: boolean; saving: boolean;
  loading: boolean; dirty: boolean; stats: { lines: number; words: number; chars: number };
  isMarkdown: boolean; markdownMode: 'preview' | 'source'; softWrap: boolean;
  isMacPlatform: boolean; showReveal: boolean;
  progressTrackRef: RefObject<HTMLDivElement | null>;
  progressFillRef: RefObject<HTMLSpanElement | null>;
  onBack: () => void; onSelectParentTrail: (trailIndex: number) => void;
  onToggleMarkdownMode: () => void; onToggleSoftWrap: () => void;
  onReload: () => void; onSave: () => void;
}) {
  useI18n();
  return (
    <header className="library-shelf-topbar library-inspect-topbar">
      <div className="library-topbar-group">
        {onToggleSidebar && (
          <button
            type="button"
            className={`library-icon-btn${sidebarCollapsed ? ' is-sidebar-expand' : ''}`}
            data-library-sidebar-toggle="true"
            aria-expanded={!sidebarCollapsed}
            aria-pressed={!sidebarCollapsed}
            title={
              sidebarCollapsed
                ? lt('Expand sidebar ⌘\\', '展开侧边栏 ⌘\\')
                : lt('Collapse sidebar ⌘\\', '收起侧边栏 ⌘\\')
            }
            aria-label={
              sidebarCollapsed
                ? lt('Expand sidebar', '展开侧边栏')
                : lt('Collapse sidebar', '收起侧边栏')
            }
            onClick={onToggleSidebar}
          >
            {sidebarCollapsed ? <PanelLeftOpen size={16} /> : <PanelLeftClose size={16} />}
          </button>
        )}
        <button
          type="button"
          className="library-topbar-action"
          data-inspector-back-parent="true"
          title={
            parentFolderLabel
              ? lt(`Back to ${parentFolderLabel}`, `返回上一级 · ${parentFolderLabel}`)
              : lt('Back to Folder', '返回目录')
          }
          onClick={onBack}
        >
          <Icon name="arrow-left" />
          <span>{lt('Back to Folder', '返回目录')}</span>
        </button>
      </div>

      <nav
        className="library-breadcrumbs library-inspect-breadcrumbs"
        aria-label={lt('Folder path', '目录路径')}
      >
        {parentTrail && parentTrail.length > 0 ? (
          parentTrail.map((crumb, idx) => {
            const isRootWithChildren = crumb.id === 'root' && parentTrail.length > 1;
            const isParent = idx === parentTrail.length - 1;
            return (
              <span
                key={`${crumb.id}-${idx}`}
                className={`library-inspect-crumb-item${isRootWithChildren ? ' is-root' : ''}${isParent ? ' is-parent' : ' is-ancestor'}`}
              >
                <button
                  type="button"
                  className="library-crumb"
                  data-inspector-crumb-index={idx}
                  title={crumb.label}
                  onClick={() => onSelectParentTrail(idx)}
                >
                  {crumb.label}
                </button>
                <span className="library-crumb-sep" aria-hidden="true">/</span>
              </span>
            );
          })
        ) : (
          target.folderName && (
            <span style={{ display: 'inline-flex', alignItems: 'center', minWidth: 0 }}>
              <button
                type="button"
                className="library-crumb"
                title={target.folderName}
                onClick={onBack}
              >
                {target.folderName}
              </button>
              <span className="library-crumb-sep" aria-hidden="true">/</span>
            </span>
          )
        )}
        <span className="library-crumb is-current" title={target.initialFile}>
          {target.title}
        </span>
        <span className="library-inspect-ext-pill" aria-hidden="true">{extBadge}</span>
      </nav>

      <div className="library-inspect-status-cluster">
        {canEditText && (
          <>
            <small className="file-save-state">
              {readOnly
                ? uiText('Read only')
                : saving
                  ? uiText('Saving…')
                  : dirty
                    ? uiText('Unsaved changes')
                    : uiText('All changes saved')}
            </small>
            <span className="library-inspect-stats" aria-label={lt('Document statistics', '文档统计')}>
              <span>{lt(`${stats.lines.toLocaleString()}L`, `${stats.lines.toLocaleString()} 行`)}</span>
              <i aria-hidden="true">·</i>
              <span>{lt(`${stats.words.toLocaleString()}w`, `${stats.words.toLocaleString()} 词`)}</span>
              <i className="is-chars-sep" aria-hidden="true">·</i>
              <span className="is-chars-stat">
                {lt(`${stats.chars.toLocaleString()}c`, `${stats.chars.toLocaleString()} 字`)}
              </span>
            </span>
          </>
        )}
      </div>

      <div className="library-topbar-actions">
        {canEditText && (
          <>
            {isMarkdown && (
              <button
                type="button"
                className={`library-topbar-action${markdownMode === 'preview' ? ' is-primary' : ''}`}
                data-inspector-md-toggle="true"
                aria-pressed={markdownMode === 'preview'}
                title={
                  markdownMode === 'preview'
                    ? lt('Switch to Markdown source', '切换为 Markdown 源码')
                    : lt('Switch to rendered preview', '切换为渲染预览')
                }
                onClick={onToggleMarkdownMode}
              >
                {markdownMode === 'preview' ? <Code2 size={13} /> : <Eye size={13} />}
                <span>{markdownMode === 'preview' ? lt('Source', '源码') : lt('Preview', '预览')}</span>
              </button>
            )}
            {(!isMarkdown || markdownMode === 'source') && (
              <button
                type="button"
                className={`library-topbar-action${softWrap ? ' is-primary' : ''}`}
                aria-pressed={softWrap}
                title={lt('Toggle soft word wrap', '切换自动换行')}
                onClick={onToggleSoftWrap}
              >
                <WrapText size={13} />
                <span>{lt('Wrap', '换行')}</span>
              </button>
            )}
            <button
              type="button"
              className="library-topbar-action"
              disabled={loading || saving}
              aria-label={uiText('Reload file')}
              title={uiText('Discard unsaved changes and reload the file')}
              onClick={onReload}
            >
              <RotateCcw size={13} />
              <span>{uiText('Reload file')}</span>
            </button>
            {!readOnly && (
              <button
                type="button"
                className={`library-topbar-action library-inspect-save-btn${dirty ? ' is-primary' : ''}`}
                disabled={!dirty || saving || loading}
                aria-label={saving ? uiText('Saving…') : uiText('Save file')}
                onClick={onSave}
              >
                <Save size={13} />
                <span>{saving ? uiText('Saving…') : uiText('Save file')}</span>
                <kbd className="studio-save-kbd" aria-hidden="true">
                  {isMacPlatform ? '⌘S' : 'Ctrl+S'}
                </kbd>
              </button>
            )}
          </>
        )}
        {showReveal ? (
          <button
            type="button"
            className="library-topbar-action"
            title={lt('Reveal', '定位文件')}
            aria-label={lt('Reveal', '定位文件')}
            onClick={() => void revealFile({ asset: target.assetRoot, path: target.initialFile })}
          >
            <Icon name="folder-opened" />
            <span>{lt('Reveal', '定位文件')}</span>
          </button>
        ) : (
          <button
            type="button"
            className="library-topbar-action"
            title={lt('Download', '下载')}
            aria-label={lt('Download', '下载')}
            onClick={() => void downloadFile({ asset: target.assetRoot, path: target.initialFile })}
          >
            <Icon name="cloud-download" />
            <span>{lt('Download', '下载')}</span>
          </button>
        )}
      </div>

      <div
        ref={progressTrackRef}
        className="reading-progress-track library-studio-reading-progress"
        data-active="false"
        aria-hidden="true"
      >
        <span ref={progressFillRef} className="reading-progress-fill" />
      </div>
    </header>
  );
}
