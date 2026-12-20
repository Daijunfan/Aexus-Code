import { memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { PluginGrant, PluginResource, PluginRights } from '../../../shared/plugin-access';
import { api } from '../api';
import { translate as uiText, useI18n } from '../i18n';
import { useDialogFocus } from '../office/useDialogFocus';
import { usePortalContainer } from '../runtime/hostContext';
import { Icon } from './Icon';

type ResourceItem = PluginResource & { active?: boolean };
type AccessEmployee = { id: string; title: string; team: string; role: string };
type AccessPayload = {
  workspace?: string;
  revision: number;
  grants: PluginGrant[];
  employees: AccessEmployee[];
};
type RightKey = 'read' | 'write' | 'create';

const RIGHTS: ReadonlyArray<RightKey> = ['read', 'write', 'create'];
const RIGHT_LABELS: Record<RightKey, string> = {
  read: 'Read access',
  write: 'Modify access',
  create: 'Create access',
};

const KIND_LABELS: Record<string, string> = {
  root: 'Top-level Creation',
  document: 'Document',
  host: 'Cloud Host',
};

const EMPTY_RIGHTS: PluginRights = { read: false, write: false, create: false };

const TriCheckbox = memo(function TriCheckbox({
  ariaLabel,
  checked,
  indeterminate,
  disabled,
  onChange,
}: {
  ariaLabel: string;
  checked: boolean;
  indeterminate: boolean;
  disabled: boolean;
  onChange: (checked: boolean) => void;
}) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (inputRef.current) inputRef.current.indeterminate = indeterminate;
  }, [indeterminate]);
  return (
    <input
      ref={inputRef}
      type="checkbox"
      aria-label={ariaLabel}
      disabled={disabled}
      checked={checked}
      onChange={(event) => onChange(event.target.checked)}
    />
  );
});

export function LibraryAccessDialog({
  target = 'host',
  initialResourceIds,
  onClose,
  onSaved,
}: {
  target?: 'host';
  workspace?: string;
  initialResourceIds?: string[];
  onClose: () => void;
  onSaved?: () => void;
}) {
  useI18n();
  const portalContainer = usePortalContainer();
  useDialogFocus('.library-access-dialog', true);

  const [resources, setResources] = useState<ResourceItem[]>([]);
  const [access, setAccess] = useState<AccessPayload | null>(null);
  const [selected, setSelected] = useState<string[]>(initialResourceIds ?? []);
  const [edits, setEdits] = useState<Record<string, Partial<PluginRights>>>({});
  const [filter, setFilter] = useState('');
  const [personFilter, setPersonFilter] = useState('');
  const deferredFilter = useDeferredValue(filter);
  const deferredPersonFilter = useDeferredValue(personFilter);
  const [limit, setLimit] = useState(250);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const busy = loading || saving;
  const savingRef = useRef(saving);
  savingRef.current = saving;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const loadSeqRef = useRef(0);
  const aliveRef = useRef(true);

  const resourceCmd = 'host.resources';
  const accessCmd = 'host.access';

  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    const scopeArgs = {};
    setLoading(true);
    setError('');
    try {
      const [catalog, current] = await Promise.all([
        api.call<{ resources: ResourceItem[] }>(resourceCmd, scopeArgs),
        api.call<AccessPayload>(accessCmd, scopeArgs),
      ]);
      if (!aliveRef.current || seq !== loadSeqRef.current) return;
      const list = catalog.resources ?? [];
      const idSet = new Set(list.map((r) => r.id));
      setResources(list);
      setAccess(current);
      setEdits({});
      setSelected((old) => {
        if (old.length) return old.filter((id) => idSet.has(id));
        if (initialResourceIds?.length) return initialResourceIds.filter((id) => idSet.has(id));
        const active = list.filter((r) => r.active).map((r) => r.id);
        return active.length ? active : list.slice(0, 1).map((r) => r.id);
      });
    } catch (cause) {
      if (!aliveRef.current || seq !== loadSeqRef.current) return;
      setError((cause as Error).message);
    } finally {
      if (aliveRef.current && seq === loadSeqRef.current) setLoading(false);
    }
  }, [accessCmd, initialResourceIds, resourceCmd, target]);

  useEffect(() => {
    aliveRef.current = true;
    void load();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.isComposing && !savingRef.current) {
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      aliveRef.current = false;
      window.removeEventListener('keydown', onKey, true);
    };
  }, [load]);

  // O(1) lookup indices so large Cloud Host catalogs + large teams stay instant.
  const resourceById = useMemo(() => {
    const map = new Map<string, ResourceItem>();
    for (const r of resources) map.set(r.id, r);
    return map;
  }, [resources]);

  const grantByKey = useMemo(() => {
    const map = new Map<string, PluginGrant>();
    for (const g of access?.grants ?? []) {
      map.set(`${g.employeeId}\0${g.resourceId}`, g);
    }
    return map;
  }, [access?.grants]);

  const selectedSet = useMemo(() => new Set(selected), [selected]);

  const currentRights = useCallback(
    (employeeId: string, resourceId: string): PluginRights => {
      const direct = grantByKey.get(`${employeeId}\0${resourceId}`);
      if (direct) return direct;
      const inheritFrom = resourceById.get(resourceId)?.inheritFrom;
      if (inheritFrom) {
        const inherited = grantByKey.get(`${employeeId}\0${inheritFrom}`);
        if (inherited) return inherited;
      }
      return EMPTY_RIGHTS;
    },
    [grantByKey, resourceById],
  );

  const supportedRights = useMemo<Record<RightKey, boolean>>(() => {
    if (!selected.length) return { read: false, write: false, create: false };
    let read = false;
    let write = false;
    let create = false;
    for (const id of selected) {
      const caps = resourceById.get(id)?.capabilities ?? RIGHTS;
      if (!read && caps.includes('read')) read = true;
      if (!write && caps.includes('write')) write = true;
      if (!create && caps.includes('create')) create = true;
      if (read && write && create) break;
    }
    return { read, write, create };
  }, [resourceById, selected]);

  const filteredResources = useMemo(() => {
    const q = deferredFilter.trim().toLowerCase();
    if (!q) return resources;
    return resources.filter(
      (r) => r.title.toLowerCase().includes(q) || r.id.toLowerCase().includes(q),
    );
  }, [resources, deferredFilter]);

  const filteredEmployees = useMemo(() => {
    const employees = access?.employees ?? [];
    const q = deferredPersonFilter.trim().toLowerCase();
    if (!q) return employees;
    return employees.filter((emp) => `${emp.title} ${emp.team}`.toLowerCase().includes(q));
  }, [access?.employees, deferredPersonFilter]);

  // Precompute per-employee checkbox states in O(E * S) using O(1) Map lookups.
  const employeeRightStates = useMemo(() => {
    const result = new Map<
      string,
      Record<RightKey, { checked: boolean; mixed: boolean }>
    >();
    const hasSelection = selected.length > 0;
    const capableIdsByRight: Record<RightKey, string[]> = {
      read: [],
      write: [],
      create: [],
    };
    for (const resId of selected) {
      const caps = resourceById.get(resId)?.capabilities ?? RIGHTS;
      if (caps.includes('read')) capableIdsByRight.read.push(resId);
      if (caps.includes('write')) capableIdsByRight.write.push(resId);
      if (caps.includes('create')) capableIdsByRight.create.push(resId);
    }
    for (const emp of filteredEmployees) {
      if (emp.role === 'secretary') {
        result.set(emp.id, {
          read: { checked: true, mixed: false },
          write: { checked: true, mixed: false },
          create: { checked: true, mixed: false },
        });
        continue;
      }
      const empEdit = edits[emp.id];
      const entry = {
        read: { checked: false, mixed: false },
        write: { checked: false, mixed: false },
        create: { checked: false, mixed: false },
      };
      if (hasSelection) {
        for (const right of RIGHTS) {
          const capableIds = capableIdsByRight[right];
          if (!capableIds.length) continue;
          const override = empEdit?.[right];
          if (override !== undefined) {
            entry[right] = { checked: Boolean(override), mixed: false };
            continue;
          }
          let trueCount = 0;
          for (const resId of capableIds) {
            if (currentRights(emp.id, resId)[right]) trueCount += 1;
          }
          entry[right] = {
            checked: trueCount === capableIds.length,
            mixed: trueCount > 0 && trueCount < capableIds.length,
          };
        }
      }
      result.set(emp.id, entry);
    }
    return result;
  }, [currentRights, edits, filteredEmployees, resourceById, selected]);

  const toggleEmployeeRight = useCallback((employeeId: string, right: RightKey, checked: boolean) => {
    setEdits((old) => ({
      ...old,
      [employeeId]: {
        ...old[employeeId],
        [right]: checked,
        ...(checked && (right === 'write' || right === 'create') ? { read: true } : {}),
        ...(!checked && right === 'read' ? { write: false, create: false } : {}),
      },
    }));
  }, []);

  const save = async () => {
    if (!access || busy) return;
    setSaving(true);
    setError('');
    try {
      const updates = selected.flatMap((resourceId) => {
        const caps = resourceById.get(resourceId)?.capabilities ?? RIGHTS;
        return access.employees
          .filter((p) => p.role !== 'secretary' && Object.keys(edits[p.id] ?? {}).length > 0)
          .map((p) => {
            const base = currentRights(p.id, resourceId);
            const patch = edits[p.id] ?? {};
            const write = caps.includes('write') ? Boolean(patch.write ?? base.write) : false;
            const create = caps.includes('create') ? Boolean(patch.create ?? base.create) : false;
            const read = caps.includes('read')
              ? Boolean((patch.read ?? base.read) || write || create)
              : false;
            return {
              employeeId: p.id,
              resourceId,
              read,
              write,
              create,
            };
          });
      });
      await api.call(accessCmd, {
        updates,
        expectedRevision: access.revision,
      });
      onSaved?.();
      onClose();
    } catch (cause) {
      if (aliveRef.current) setError((cause as Error).message);
    } finally {
      if (aliveRef.current) setSaving(false);
    }
  };

  const titleText = uiText('Cloud Hosts');
  const subtitleText = uiText('Manage per-employee access for Cloud Hosts');

  return createPortal(
    <div
      className="library-modal-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !saving) onClose();
      }}
    >
      <section
        role="dialog"
        aria-modal="true"
        aria-label={uiText('Authorized people')}
        className="library-modal-card library-access-dialog"
      >
        <header className="library-access-header">
          <div>
            <small>{uiText('Authorized people')}</small>
            <h2>{titleText}</h2>
            <p>{subtitleText}</p>
          </div>
          <button
            type="button"
            className="library-icon-btn"
            aria-label={uiText('Close authorization')}
            disabled={saving}
            onClick={onClose}
          >
            <Icon name="close" />
          </button>
        </header>

        <div className="library-access-columns">
          <section className="library-access-pane is-resources-pane">
            <div className="library-access-pane-head">
              <h3>
                {uiText('Resources')} <small>({selected.length})</small>
              </h3>
              <div className="library-access-bulk-actions">
                <button
                  type="button"
                  disabled={busy || !filteredResources.length}
                  onClick={() => {
                    const nonRoot = filteredResources.filter((r) => r.kind !== 'root');
                    const pool = nonRoot.length ? nonRoot : filteredResources;
                    setSelected(pool.slice(0, limit).map((r) => r.id));
                    setEdits({});
                  }}
                >
                  {uiText('Select all resources')}
                </button>
                <button
                  type="button"
                  disabled={busy || !selected.length}
                  onClick={() => {
                    setSelected([]);
                    setEdits({});
                  }}
                >
                  {uiText('Clear selection')}
                </button>
              </div>
            </div>
            <input
              type="search"
              aria-label={uiText('Search assets')}
              placeholder={uiText('Search…')}
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
            />
            <div className="library-access-list">
              {filteredResources.slice(0, limit).map((resource) => {
                const isSelected = selectedSet.has(resource.id);
                return (
                  <label key={resource.id} className={isSelected ? 'is-selected' : ''}>
                    <input
                      type="checkbox"
                      disabled={busy}
                      checked={isSelected}
                      onChange={() => {
                        setSelected((old) =>
                          old.includes(resource.id)
                            ? old.filter((id) => id !== resource.id)
                            : [...old, resource.id],
                        );
                        setEdits({});
                      }}
                    />
                    <span>
                      <strong title={resource.title}>{resource.title}</strong>
                      <small>{uiText(KIND_LABELS[resource.kind] ?? resource.kind)}</small>
                    </span>
                  </label>
                );
              })}
              {filteredResources.length > limit && (
                <button
                  type="button"
                  className="library-subtle-btn"
                  onClick={() => setLimit((old) => old + 250)}
                >
                  {uiText('Load more')}
                </button>
              )}
              {!filteredResources.length && !loading && (
                <p className="library-empty-note">{uiText('No results found')}</p>
              )}
            </div>
          </section>

          <section className="library-access-pane is-permissions-pane">
            <div className="library-access-pane-head">
              <h3>{uiText('Employee permissions')}</h3>
            </div>
            <input
              type="search"
              aria-label={uiText('Search employees')}
              placeholder={uiText('Search employees…')}
              value={personFilter}
              onChange={(event) => setPersonFilter(event.target.value)}
            />
            <div className="library-access-list">
              <div className="library-access-matrix-row is-header">
                <span>{uiText('Employee')}</span>
                {RIGHTS.map((right) => (
                  <span key={right}>{uiText(RIGHT_LABELS[right])}</span>
                ))}
              </div>
              {filteredEmployees.map((emp) => {
                const automatic = emp.role === 'secretary';
                const rowState = employeeRightStates.get(emp.id);
                return (
                  <div key={emp.id} className="library-access-matrix-row">
                    <span>
                      <strong title={emp.title}>{emp.title}</strong>
                      <small>
                        {automatic
                          ? uiText('Secretary · Full access')
                          : emp.team || uiText('Employee')}
                      </small>
                    </span>
                    {RIGHTS.map((right) => {
                      const cell = rowState?.[right] ?? { checked: false, mixed: false };
                      return (
                        <TriCheckbox
                          key={right}
                          ariaLabel={`${emp.title} ${uiText(RIGHT_LABELS[right])}`}
                          disabled={busy || automatic || !supportedRights[right]}
                          checked={automatic || cell.checked}
                          indeterminate={!automatic && cell.mixed}
                          onChange={(checked) => toggleEmployeeRight(emp.id, right, checked)}
                        />
                      );
                    })}
                  </div>
                );
              })}
              {!filteredEmployees.length && !loading && (
                <p className="library-empty-note">{uiText('Add an employee in Message to assign access.')}</p>
              )}
            </div>
          </section>
        </div>

        <p className="library-access-hint">
          {uiText(
            'Only selected items are updated. Secretary is always authorized. Write or create permission automatically includes read.',
          )}
        </p>

        {error && (
          <div role="alert" className="library-error-banner">
            <span>{error}</span>
            <button type="button" disabled={busy} onClick={() => void load()}>
              {uiText('Retry')}
            </button>
          </div>
        )}

        <footer className="library-access-footer">
          <button type="button" className="btn" disabled={saving} onClick={onClose}>
            {uiText('Cancel')}
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={busy || !selected.length || !Object.keys(edits).length}
            onClick={() => void save()}
          >
            {uiText(saving ? 'Saving authorization…' : 'Save access')}
          </button>
        </footer>
      </section>
    </div>,
    portalContainer,
  );
}
