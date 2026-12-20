import '../styles/library-modals.css';
import '../styles/settings-library-craft.css';
import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, Search, Trash2, X } from 'lucide-react';
import type { LibraryCategory } from '../../../shared/preferences';
import type { Store } from '../../../shared/types';
import { hasVisibleFloatingMenu } from '../chat/useMessageSurfaceVisible';
import { BotGroupAvatar } from '../components/bots/BotGroupAvatar';
import { ChannelAvatar } from '../components/ChannelAvatar';
import { EmployeePortrait } from '../components/EmployeePortrait';
import { GroupAvatar } from '../components/GroupAvatar';
import { Icon } from '../components/Icon';
import { activeDialog, isEmbeddedKeyInScope, useDialogFocus } from '../office/useDialogFocus';
import { resolveScopedRoot, useHostRuntime, usePortalContainer } from '../runtime/hostContext';
import { lt, useI18n } from './libraryText';
import { renderHostOSIcon, varietyIcon, type ShelfFolderCard } from './libraryViewModel';

type StoredSession = Store['sessions'][number];

export type LibraryCategoryModalProps = {
  open: boolean;
  mode: 'create' | 'edit';
  initialCategory?: LibraryCategory | null;
  initialItemIds?: string[];
  allCards: ShelfFolderCard[];
  employeesById: Map<string, StoredSession>;
  onClose: () => void;
  onSave: (category: LibraryCategory) => Promise<void>;
  onDelete?: (categoryId: string) => Promise<void>;
};

export const LibraryCategoryModal = memo(function LibraryCategoryModal({
  open,
  mode,
  initialCategory,
  initialItemIds,
  allCards,
  employeesById,
  onClose,
  onSave,
  onDelete,
}: LibraryCategoryModalProps) {
  useI18n();
  const host = useHostRuntime();
  const portalContainer = usePortalContainer();
  const [name, setName] = useState('');
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [query, setQuery] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const formRef = useRef<HTMLFormElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useDialogFocus(
    '.library-category-modal',
    open,
    undefined,
    '[data-library-category-name="true"]',
    formRef,
  );

  const sessionStore = useMemo(
    () => ({ sessions: Array.from(employeesById.values()) }),
    [employeesById],
  );

  useEffect(() => {
    if (!open) return;
    setName(initialCategory?.name ?? '');
    setSelectedIds(initialCategory?.itemIds ?? initialItemIds ?? []);
    setQuery('');
    setError('');
    setSaving(false);
    const scopeRoot = host.rootElement ?? resolveScopedRoot(formRef.current);
    if (host.visible !== false && scopeRoot?.dataset?.hostVisible !== 'false') {
      const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
      const inExternalSibling =
        scopeRoot?.dataset?.hostMode === 'embedded' &&
        activeEl &&
        activeEl !== document.documentElement &&
        !(activeEl instanceof HTMLElement && activeEl.tagName === 'BODY') &&
        !scopeRoot.contains(activeEl) &&
        !portalContainer?.contains(activeEl);
      if (!inExternalSibling) {
        inputRef.current?.focus({ preventScroll: true });
      }
    }
  }, [open, initialCategory, initialItemIds, host.rootElement, host.visible, portalContainer]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== 'Escape' ||
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229 ||
        saving
      ) {
        return;
      }
      if (host.visible === false) return;
      const dialogEl = formRef.current;
      const scopeRoot = host.rootElement ?? resolveScopedRoot(dialogEl);
      const portalRoot = host.portalContainer ?? portalContainer;
      const topDialog = activeDialog(dialogEl ?? scopeRoot);
      const isTopModal = Boolean(dialogEl?.isConnected && (!topDialog || topDialog === dialogEl));
      if (!isEmbeddedKeyInScope(event, scopeRoot, portalRoot, isTopModal)) return;
      if (topDialog && dialogEl && topDialog !== dialogEl) return;
      if (hasVisibleFloatingMenu(dialogEl ?? scopeRoot)) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [
    open,
    saving,
    onClose,
    host.visible,
    host.rootElement,
    host.portalContainer,
    portalContainer,
  ]);

  const filteredCards = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return allCards;
    return allCards.filter(
      (c) =>
        c.title.toLowerCase().includes(q) ||
        c.subtitle.toLowerCase().includes(q) ||
        c.id.toLowerCase().includes(q),
    );
  }, [allCards, query]);

  if (!open) return null;

  const selectedSet = new Set(selectedIds);
  const toggleItem = (id: string) => {
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) {
      setError(lt('Please enter a category name.', '请输入分类名称。'));
      inputRef.current?.focus();
      return;
    }
    setSaving(true);
    setError('');
    try {
      const id =
        initialCategory?.id ||
        `libcat_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
      await onSave({ id, name: trimmed, itemIds: selectedIds });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!initialCategory || !onDelete || saving) return;
    setSaving(true);
    setError('');
    try {
      await onDelete(initialCategory.id);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return createPortal(
    <div
      className="library-modal-backdrop library-category-modal-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <form
        ref={formRef}
        className="library-category-modal"
        role="dialog"
        aria-modal="true"
        aria-label={
          mode === 'create' ? lt('Create Library Category', '新建资料库分类') : lt('Edit Library Category', '编辑资料库分类')
        }
        onSubmit={(e) => void handleSubmit(e)}
      >
        <header className="library-category-modal-head">
          <div>
            <strong>
              {mode === 'create' ? lt('Create Category', '新建分类') : lt('Edit Category', '编辑分类')}
            </strong>
            <small>
              {lt(
                'Group hosts, workspaces, and conversations together without moving files.',
                '将主机、工作空间与会话按主题分组，不会移动原始文件。',
              )}
            </small>
          </div>
          <button
            type="button"
            className="library-icon-btn"
            aria-label={lt('Close', '关闭')}
            onClick={onClose}
          >
            <X size={15} aria-hidden="true" />
          </button>
        </header>

        <div className="library-category-modal-body">
          <label className="library-category-field">
            <span>{lt('Category name', '分类名称')}</span>
            <input
              ref={inputRef}
              type="text"
              maxLength={80}
              data-library-category-name="true"
              value={name}
              placeholder={lt('e.g. Lab Servers, Core Projects…', '例如：实验靶机、核心项目、常用主机…')}
              onChange={(e) => setName(e.target.value)}
            />
          </label>

          <div className="library-category-picker-head">
            <span>
              {lt('Included spaces & hosts', '包含的空间与主机')}{' '}
              <b>{selectedIds.length}</b>
            </span>
            <div className="library-category-picker-search">
              <Search size={13} aria-hidden="true" />
              <input
                type="search"
                value={query}
                placeholder={lt('Filter…', '筛选…')}
                onChange={(e) => setQuery(e.target.value)}
              />
            </div>
          </div>

          <div className="library-category-picker-list" role="listbox" aria-multiselectable="true">
            {filteredCards.map((card) => {
              const checked = selectedSet.has(card.id);
              const emp = card.employeeId ? employeesById.get(card.employeeId) : undefined;
              return (
                <button
                  key={card.id}
                  type="button"
                  role="option"
                  aria-selected={checked}
                  data-category-pick-id={card.id}
                  className={`library-category-pick-row${checked ? ' is-selected' : ''}`}
                  onClick={() => toggleItem(card.id)}
                >
                  <span className="library-category-pick-check" aria-hidden="true">
                    {checked ? <Check size={12} /> : null}
                  </span>
                  <span className="library-category-pick-icon" aria-hidden="true">
                    {card.isLocalHost ? (
                      renderHostOSIcon({ os: card.localHostOs || 'macos', name: card.title })
                    ) : card.host ? (
                      renderHostOSIcon(card.host)
                    ) : emp ? (
                      <EmployeePortrait employeeId={emp.id} engine={emp.engine} avatar={emp.avatar} color={emp.color} />
                    ) : card.group?.bot ? (
                      <BotGroupAvatar group={card.group} />
                    ) : card.group ? (
                      <GroupAvatar group={card.group} store={sessionStore} />
                    ) : card.channel ? (
                      <ChannelAvatar
                        kind={card.channel.kind}
                        avatar={card.channel.avatar}
                        name={card.channel.name}
                      />
                    ) : (
                      <Icon name={varietyIcon(card.variety)} />
                    )}
                  </span>
                  <span className="library-category-pick-text">
                    <strong>{card.title}</strong>
                    <small>{card.subtitle}</small>
                  </span>
                </button>
              );
            })}
            {filteredCards.length === 0 && (
              <p className="library-category-picker-empty">
                {lt('No matching spaces or hosts.', '没有匹配的空间或主机。')}
              </p>
            )}
          </div>

          {error && (
            <p className="library-category-modal-error" role="alert">
              {error}
            </p>
          )}
        </div>

        <footer className="library-category-modal-foot">
          {mode === 'edit' && initialCategory && onDelete ? (
            <button
              type="button"
              className="library-category-btn is-danger"
              disabled={saving}
              onClick={() => void handleDelete()}
            >
              <Trash2 size={13} aria-hidden="true" />
              <span>{lt('Delete', '删除分类')}</span>
            </button>
          ) : (
            <span />
          )}
          <div className="library-category-foot-actions">
            <button
              type="button"
              className="library-category-btn"
              disabled={saving}
              onClick={onClose}
            >
              {lt('Cancel', '取消')}
            </button>
            <button
              type="submit"
              className="library-category-btn is-primary"
              data-library-category-save="true"
              disabled={saving}
            >
              {saving ? lt('Saving…', '保存中…') : lt('Save', '保存')}
            </button>
          </div>
        </footer>
      </form>
    </div>,
    portalContainer,
  );
});
