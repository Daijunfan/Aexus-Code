import '../styles/library-modals.css';
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import type { CloudHost } from '../../../shared/remote';
import { api } from '../api';
import { AppSelect } from '../components/AppSelect';
import { Icon } from '../components/Icon';
import { useDialogFocus } from '../office/useDialogFocus';
import { usePortalContainer } from '../runtime/hostContext';
import { lt, useI18n } from './libraryText';

type HostOs = 'linux' | 'macos' | 'windows';

type HostDraft = {
  name: string;
  host: string;
  os: HostOs;
  distribution: string;
  port: string;
  defaultDirectory: string;
  identityFile: string;
  password: string;
  jump: string;
  notes: string;
};

type HostPayload = {
  name: string;
  host: string;
  os: HostOs;
  distribution?: string;
  port: number;
  defaultDirectory: string;
  identityFile: string;
  jump: string;
  notes: string;
  password?: string;
};

type HostCheckResult = {
  connected: boolean;
  checkedAt: number;
  environment?: {
    os?: string;
    hostname?: string;
    distribution?: string;
    distributionName?: string;
  };
  error?: string;
};

function emptyDraft(): HostDraft {
  return {
    name: '',
    host: '',
    os: 'linux',
    distribution: '',
    port: '22',
    defaultDirectory: '~',
    identityFile: '',
    password: '',
    jump: '',
    notes: '',
  };
}

function hostToDraft(host: CloudHost): HostDraft {
  return {
    name: host.name,
    host: host.host,
    os: host.os,
    distribution: host.distribution ?? '',
    port: host.port ? String(host.port) : '22',
    defaultDirectory: host.defaultDirectory || '~',
    identityFile: host.identityFile ?? '',
    password: '',
    jump: host.jump ?? '',
    notes: host.notes ?? '',
  };
}

export function CloudHostModal({
  open,
  host,
  onClose,
  onSaved,
  onRemoved,
  onOpenAccess,
}: {
  open: boolean;
  host?: CloudHost | null;
  onClose: () => void;
  onSaved: (host: CloudHost) => void;
  onRemoved?: (id: string) => void;
  onOpenAccess?: (hostId: string) => void;
}) {
  useI18n();
  const portalContainer = usePortalContainer();
  useDialogFocus('.cloud-host-modal-card', open);

  const [draft, setDraft] = useState<HostDraft>(() => (host ? hostToDraft(host) : emptyDraft()));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [checking, setChecking] = useState(false);
  const [check, setCheck] = useState<HostCheckResult | null>(null);

  const editingId = host?.id;

  useEffect(() => {
    if (!open) return;
    setDraft(host ? hostToDraft(host) : emptyDraft());
    setSaving(false);
    setError('');
    setConfirmRemove(false);
    setChecking(false);
    setCheck(null);
  }, [open, host?.id, host?.updatedAt]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (event.key === 'Escape' && !event.isComposing && event.keyCode !== 229 && !saving) {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open, saving, onClose]);

  if (!open) return null;

  const title = host
    ? lt('Edit Cloud Host', '编辑云主机')
    : lt('Add Cloud Host', '添加云主机');

  const update = <K extends keyof HostDraft>(key: K, value: HostDraft[K]) => {
    setCheck(null);
    setError('');
    setDraft((previous) => ({ ...previous, [key]: value }));
  };

  const save = async () => {
    if (saving) return;

    const name = draft.name.trim();
    const target = draft.host.trim();
    if (!name || !target) {
      setError(lt('Name and SSH target are required.', '名称和 SSH 地址为必填项。'));
      return;
    }

    const port = Number(draft.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      setError(lt('SSH port must be between 1 and 65535.', 'SSH 端口必须在 1–65535 之间。'));
      return;
    }

    const payload: HostPayload = {
      name,
      host: target,
      os: draft.os,
      ...(draft.os === 'linux' && draft.distribution ? { distribution: draft.distribution } : {}),
      port,
      defaultDirectory: draft.defaultDirectory.trim() || '~',
      identityFile: draft.identityFile.trim(),
      jump: draft.jump.trim(),
      notes: draft.notes.trim(),
    };
    // An empty password on update keeps the stored secret; on create it is omitted.
    // Never send `password: ''`, which would wipe an encrypted saved credential.
    if (draft.password.trim().length > 0) payload.password = draft.password;

    setSaving(true);
    setError('');
    try {
      const saved = editingId
        ? await api.call<CloudHost>('host.update', { id: editingId, patch: payload })
        : await api.call<CloudHost>('host.create', payload);
      onSaved(saved);
      onClose();
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const testConnection = async () => {
    if (!editingId || checking) return;
    setChecking(true);
    setError('');
    setCheck(null);
    try {
      const result = await api.call<HostCheckResult>('host.check', { id: editingId });
      setCheck(result);
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setChecking(false);
    }
  };

  const remove = async () => {
    if (!editingId || saving) return;
    setSaving(true);
    setError('');
    try {
      await api.call<{ removed: true; id: string }>('host.remove', { id: editingId });
      onRemoved?.(editingId);
      onClose();
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return createPortal(
    <div
      className="library-modal-backdrop"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget && !saving) onClose();
      }}
    >
      <section
        className="library-modal-card cloud-host-modal-card"
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <header className="library-access-header">
          <div>
            <small>{lt('Cloud Hosts', '云主机')}</small>
            <h2>{title}</h2>
          </div>
          <button
            type="button"
            className="library-icon-btn"
            aria-label={lt('Close', '关闭')}
            disabled={saving}
            onClick={onClose}
          >
            <Icon name="close" />
          </button>
        </header>

        <form
          className="cloud-host-modal-form"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <div className="cloud-host-modal-body">
            {error && (
              <div className="library-error-banner" role="alert">
                <Icon name="warning" />
                <span>{error}</span>
                <button type="button" aria-label={lt('Dismiss', '忽略')} onClick={() => setError('')}>
                  <Icon name="close" />
                </button>
              </div>
            )}

            {check && (
              <div
                className={check.connected ? 'library-status-banner' : 'library-error-banner'}
                role={check.connected ? 'status' : 'alert'}
              >
                <Icon name={check.connected ? 'check' : 'warning'} />
                <span>
                  {check.connected
                    ? `${lt('Connected', '已连接')}${
                        check.environment?.os ? ` · ${check.environment.os}` : ''
                      }`
                    : check.error ?? lt('Connection failed', '连接失败')}
                </span>
                <button
                  type="button"
                  aria-label={lt('Dismiss', '忽略')}
                  onClick={() => setCheck(null)}
                >
                  <Icon name="close" />
                </button>
              </div>
            )}

            <div className="library-form-grid">
            <label>
              <span>{lt('Name', '名称')}</span>
              <input
                type="text"
                required
                aria-label={lt('Name', '名称')}
                value={draft.name}
                onChange={(event) => update('name', event.target.value)}
              />
            </label>

            <label>
              <span>{lt('SSH target (user@ip or hostname)', 'SSH 地址（user@ip 或主机名）')}</span>
              <input
                type="text"
                required
                placeholder="ubuntu@10.0.0.12"
                aria-label={lt('SSH target (user@ip or hostname)', 'SSH 地址（user@ip 或主机名）')}
                value={draft.host}
                onChange={(event) => update('host', event.target.value)}
              />
            </label>

            <label>
              <span>{lt('Operating system', '操作系统')}</span>
              <AppSelect
                aria-label={lt('Operating system', '操作系统')}
                value={draft.os}
                onChange={(event) => update('os', event.target.value as HostOs)}
              >
                <option value="linux">Linux</option>
                <option value="macos">macOS</option>
                <option value="windows">Windows</option>
              </AppSelect>
            </label>

            {draft.os === 'linux' && (
              <label>
                <span>{lt('Linux Distribution (Icon)', 'Linux 发行版（图标）')}</span>
                <AppSelect
                  aria-label={lt('Linux Distribution (Icon)', 'Linux 发行版（图标）')}
                  value={draft.distribution}
                  onChange={(event) => update('distribution', event.target.value)}
                >
                  <option value="">{lt('Auto / Generic Linux', '自动识别 / 通用 Linux')}</option>
                  <option value="kali">Kali Linux</option>
                  <option value="ubuntu">Ubuntu</option>
                  <option value="debian">Debian</option>
                  <option value="rocky">Rocky / CentOS / RHEL</option>
                </AppSelect>
              </label>
            )}

            <label>
              <span>{lt('SSH port', 'SSH 端口')}</span>
              <input
                type="number"
                min={1}
                max={65535}
                required
                placeholder="22"
                aria-label={lt('SSH port', 'SSH 端口')}
                value={draft.port}
                onChange={(event) => update('port', event.target.value)}
              />
            </label>

            <label>
              <span>{lt('Default directory', '默认目录')}</span>
              <input
                type="text"
                required
                aria-label={lt('Default directory', '默认目录')}
                value={draft.defaultDirectory}
                onChange={(event) => update('defaultDirectory', event.target.value)}
              />
            </label>

            <label>
              <span>{lt('Identity key file', '身份密钥文件')}</span>
              <input
                type="text"
                placeholder="~/.ssh/id_ed25519"
                aria-label={lt('Identity key file', '身份密钥文件')}
                value={draft.identityFile}
                onChange={(event) => update('identityFile', event.target.value)}
              />
            </label>

            <label>
              <span>{lt('ProxyJump host', '跳板机（ProxyJump）')}</span>
              <input
                type="text"
                placeholder="bastion@jump.example.com"
                aria-label={lt('ProxyJump host', '跳板机（ProxyJump）')}
                value={draft.jump}
                onChange={(event) => update('jump', event.target.value)}
              />
            </label>

            <label className="is-wide">
              <span>{lt('SSH password', 'SSH 密码')}</span>
              <input
                type="password"
                autoComplete="new-password"
                aria-label={lt('SSH password', 'SSH 密码')}
                placeholder={
                  host?.hasPassword ? lt('Saved', '已保存') : lt('Optional', '可选')
                }
                value={draft.password}
                onChange={(event) => update('password', event.target.value)}
              />
            </label>

            <label className="is-wide">
              <span>{lt('Notes', '备注')}</span>
              <textarea
                rows={2}
                aria-label={lt('Notes', '备注')}
                value={draft.notes}
                onChange={(event) => update('notes', event.target.value)}
              />
            </label>
          </div>
          </div>

          <footer className="library-host-form-actions">
            <div className="library-host-form-left">
              {editingId && (
                <button type="button" className="btn" disabled={checking || saving} onClick={() => void testConnection()}>
                  <Icon name={checking ? 'loading' : 'sync'} />
                  <span>{lt('Test SSH Connection', '测试 SSH 连接')}</span>
                </button>
              )}
              {editingId && onOpenAccess && (
                <button type="button" className="btn" onClick={() => onOpenAccess?.(editingId)}>
                  <Icon name="person" />
                  <span>{lt('Authorized People', '授权成员')}</span>
                </button>
              )}
              {editingId &&
                (confirmRemove ? (
                  <span className="library-confirm-delete">
                    <span>{lt('Remove this cloud host?', '确定移除这台云主机吗？')}</span>
                    <button
                      type="button"
                      className="btn danger"
                      disabled={saving}
                      onClick={() => void remove()}
                    >
                      {lt('Confirm', '确认')}
                    </button>
                    <button
                      type="button"
                      className="btn"
                      disabled={saving}
                      onClick={() => setConfirmRemove(false)}
                    >
                      {lt('Cancel', '取消')}
                    </button>
                  </span>
                ) : (
                  <button
                    type="button"
                    className="btn danger"
                    disabled={saving}
                    onClick={() => setConfirmRemove(true)}
                  >
                    <Icon name="trash" />
                    <span>{lt('Remove Host', '移除主机')}</span>
                  </button>
                ))}
            </div>

            <div className="library-host-form-right">
              <button type="button" className="btn" disabled={saving} onClick={onClose}>
                {lt('Cancel', '取消')}
              </button>
              <button type="submit" className="btn primary" disabled={saving}>
                {saving ? lt('Saving…', '保存中…') : lt('Save', '保存')}
              </button>
            </div>
          </footer>
        </form>
      </section>
    </div>,
    portalContainer,
  );
}
