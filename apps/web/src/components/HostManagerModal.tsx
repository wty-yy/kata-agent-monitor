import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import clsx from 'clsx';
import {
  Check,
  Download,
  Edit3,
  Loader2,
  Plus,
  RefreshCw,
  Server,
  Trash2,
  X,
} from 'lucide-react';
import type { HostInfo, SshConfigHost } from '@agent-monitor/shared';
import { useI18n } from '../hooks/useI18n';
import { localizeHostName } from '../i18n';
import { api } from '../utils/api';
import { HostStatusDot } from './StatusPrimitives';
import { ConfirmDialog } from './ConfirmDialog';

interface HostManagerModalProps {
  open: boolean;
  hosts: HostInfo[];
  onClose: () => void;
  onRefreshState: () => Promise<void>;
  onFeedback: (kind: 'info' | 'error', title: string, preview?: string) => void;
}

export function HostManagerModal({
  open,
  hosts,
  onClose,
  onRefreshState,
  onFeedback,
}: HostManagerModalProps) {
  const { locale, t } = useI18n();
  const [tab, setTab] = useState<'hosts' | 'import' | 'add'>('hosts');
  const [candidates, setCandidates] = useState<SshConfigHost[]>([]);
  const [loadingCandidates, setLoadingCandidates] = useState(false);
  const [importingAlias, setImportingAlias] = useState<string | null>(null);

  // Add / Edit form state
  const [editingHostId, setEditingHostId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [sshHost, setSshHost] = useState('');
  const [sshPort, setSshPort] = useState('');
  const [sshUser, setSshUser] = useState('');
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  // Row busy state
  const [busyHostId, setBusyHostId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<HostInfo | null>(null);
  const [deleting, setDeleting] = useState(false);

  const onFeedbackRef = useRef(onFeedback);
  onFeedbackRef.current = onFeedback;
  const wasOpenRef = useRef(false);

  const loadSshConfig = useCallback(async () => {
    setLoadingCandidates(true);
    try {
      const res = await api.getSshConfig();
      setCandidates(res.candidates ?? []);
    } catch (err) {
      onFeedbackRef.current(
        'error',
        t('hosts.errReadSshConfig'),
        err instanceof Error ? err.message : undefined,
      );
    } finally {
      setLoadingCandidates(false);
    }
  }, [t]);

  // Reset transient error only on closed -> open transition
  useEffect(() => {
    const justOpened = open && !wasOpenRef.current;
    wasOpenRef.current = open;
    if (justOpened) {
      setFormError(null);
    }
  }, [open]);

  // Separate Escape listener
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !deleteTarget) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, deleteTarget, onClose]);

  // Fetch ~/.ssh/config once when opening / switching to the import tab
  useEffect(() => {
    if (open && tab === 'import') {
      void loadSshConfig();
    }
  }, [open, tab, loadSshConfig]);

  const resetForm = () => {
    setEditingHostId(null);
    setName('');
    setSshHost('');
    setSshPort('');
    setSshUser('');
    setFormError(null);
  };

  const startEdit = (host: HostInfo) => {
    setEditingHostId(host.id);
    setName(host.name);
    setSshHost(host.sshHost ?? '');
    setSshPort(host.sshPort ? String(host.sshPort) : '');
    setSshUser(host.sshUser ?? '');
    setFormError(null);
    setTab('add');
  };

  const handleSubmitForm = async (e: FormEvent) => {
    e.preventDefault();
    setFormError(null);
    const cleanName = name.trim();
    const cleanSshHost = sshHost.trim();
    if (!cleanName || !cleanSshHost) {
      setFormError(t('hosts.errRequired'));
      return;
    }

    const parsedPort = sshPort.trim() ? Number.parseInt(sshPort.trim(), 10) : undefined;
    if (parsedPort !== undefined && (!Number.isFinite(parsedPort) || parsedPort < 1 || parsedPort > 65535)) {
      setFormError(t('hosts.errPortRange'));
      return;
    }

    setSaving(true);
    try {
      if (editingHostId) {
        await api.updateHost(editingHostId, {
          name: cleanName,
          sshHost: cleanSshHost,
          sshPort: parsedPort,
          sshUser: sshUser.trim() || undefined,
        });
        onFeedback('info', t('hosts.updated'), cleanName);
      } else {
        await api.createHost({
          name: cleanName,
          sshHost: cleanSshHost,
          sshPort: parsedPort,
          sshUser: sshUser.trim() || undefined,
        });
        onFeedback('info', t('hosts.added'), cleanName);
      }
      await onRefreshState();
      resetForm();
      setTab('hosts');
    } catch (err) {
      setFormError(err instanceof Error ? err.message : t('hosts.saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  const handleImportCandidate = async (c: SshConfigHost) => {
    setImportingAlias(c.alias);
    try {
      await api.createHost({
        name: c.alias,
        sshHost: c.alias,
        sshPort: c.port,
        sshUser: c.user,
      });
      await onRefreshState();
      await loadSshConfig();
      onFeedback('info', t('hosts.imported'), c.alias);
    } catch (err) {
      onFeedback('error', t('hosts.importFailed', { alias: c.alias }), err instanceof Error ? err.message : undefined);
    } finally {
      setImportingAlias(null);
    }
  };

  const handleToggleEnabled = async (host: HostInfo) => {
    setBusyHostId(host.id);
    try {
      await api.updateHost(host.id, { enabled: !host.enabled });
      await onRefreshState();
    } catch (err) {
      onFeedback('error', t('hosts.toggleFailed'), err instanceof Error ? err.message : undefined);
    } finally {
      setBusyHostId(null);
    }
  };

  const handleReconnect = async (host: HostInfo) => {
    setBusyHostId(host.id);
    try {
      await api.reconnectHost(host.id);
      await onRefreshState();
      onFeedback('info', t('hosts.reconnected'), host.name);
    } catch (err) {
      onFeedback('error', t('hosts.reconnectFailed', { name: host.name }), err instanceof Error ? err.message : undefined);
    } finally {
      setBusyHostId(null);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await api.deleteHost(deleteTarget.id);
      await onRefreshState();
      onFeedback('info', t('hosts.deleted'), deleteTarget.name);
      setDeleteTarget(null);
    } catch (err) {
      onFeedback('error', t('hosts.deleteFailed'), err instanceof Error ? err.message : undefined);
    } finally {
      setDeleting(false);
    }
  };

  return (
    <>
      <AnimatePresence>
        {open && (
          <div
            className="fixed inset-0 z-40 flex items-center justify-center p-4"
            role="dialog"
            aria-modal="true"
            aria-labelledby="am-host-modal-title"
          >
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.14 }}
              className="fixed inset-0 bg-[var(--backdrop-overlay)]"
              onClick={onClose}
            />

            <motion.div
              initial={{ opacity: 0, scale: 0.97, y: 6 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.97, y: 4 }}
              transition={{ duration: 0.15, ease: 'easeOut' }}
              className="relative z-10 flex max-h-[85vh] w-full max-w-2xl flex-col overflow-hidden rounded-lg border border-[var(--border-hover)] bg-[var(--bg-surface-1)]"
              style={{ boxShadow: 'var(--shadow-floating)' }}
            >
              {/* Header */}
              <div className="flex shrink-0 items-center justify-between border-b border-[var(--border-subtle)] px-5 py-3.5">
                <div className="flex items-center gap-2">
                  <Server className="h-4 w-4 text-[var(--color-accent)]" strokeWidth={1.8} />
                  <h2
                    id="am-host-modal-title"
                    className="text-[14px] font-semibold text-[var(--text-primary)]"
                  >
                    {t('hosts.title')}
                  </h2>
                </div>
                <button
                  type="button"
                  onClick={onClose}
                  className="flex h-7 w-7 items-center justify-center rounded text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  aria-label={t('common.close')}
                >
                  <X className="h-4 w-4" />
                </button>
              </div>

              {/* Navigation Tabs */}
              <div className="flex shrink-0 items-center gap-1 border-b border-[var(--border-subtle)] bg-[var(--bg-surface-2)]/50 px-5 pt-2">
                {(
                  [
                    { id: 'hosts', label: t('hosts.tabConfigured', { count: hosts.length }) },
                    { id: 'import', label: t('hosts.tabImport') },
                    { id: 'add', label: editingHostId ? t('hosts.tabEdit') : t('hosts.tabAdd') },
                  ] as const
                ).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      if (item.id !== 'add') setEditingHostId(null);
                      setTab(item.id);
                    }}
                    className={clsx(
                      'relative -mb-px border-b-2 px-3 py-2 text-[12px] font-medium whitespace-nowrap',
                      tab === item.id
                        ? 'border-[var(--color-accent)] text-[var(--text-primary)]'
                        : 'border-transparent text-[var(--text-muted)] hover:text-[var(--text-secondary)]',
                    )}
                  >
                    {item.label}
                  </button>
                ))}
              </div>

              {/* Body */}
              <div className="min-h-0 flex-1 overflow-y-auto">
                {tab === 'hosts' && (
                  <div className="divide-y divide-[var(--border-subtle)]">
                    {hosts.map((host) => {
                      const isBusy = busyHostId === host.id;
                      const connLabel =
                        host.connectionState === 'connected'
                          ? host.latencyMs != null
                            ? t('topbar.onlineLatency', { ms: host.latencyMs })
                            : t('topbar.online')
                          : host.connectionState === 'connecting'
                            ? t('hosts.statusConnecting')
                            : host.connectionState === 'error'
                              ? t('hosts.statusError')
                              : t('hosts.statusDisconnected');

                      return (
                        <div
                          key={host.id}
                          className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2">
                              <HostStatusDot state={host.connectionState} />
                              <span className="truncate text-[13px] font-semibold text-[var(--text-primary)]">
                                {localizeHostName(host.name, host.isLocal, locale)}
                              </span>
                              {host.isLocal ? (
                                <span className="rounded bg-[var(--bg-accent-tint)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--color-accent)]">
                                  {t('hosts.localBadge')}
                                </span>
                              ) : (
                                <span className="truncate font-mono-code text-[11px] text-[var(--text-muted)]">
                                  {host.sshUser ? `${host.sshUser}@` : ''}
                                  {host.sshHost}
                                  {host.sshPort ? `:${host.sshPort}` : ''}
                                </span>
                              )}
                            </div>

                            <div className="mt-1 flex flex-wrap items-center gap-3 text-[11px] text-[var(--text-muted)] tabular-nums">
                              <span>{connLabel}</span>
                              <span>
                                {host.stats.agentPanes} AI / {host.stats.totalPanes} Panes
                              </span>
                              {host.errorMessage && (
                                <span className="truncate text-[var(--color-error)]" title={host.errorMessage}>
                                  {host.errorMessage}
                                </span>
                              )}
                            </div>
                          </div>

                          {!host.isLocal && (
                            <div className="flex shrink-0 items-center gap-1.5">
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => handleToggleEnabled(host)}
                                className={clsx(
                                  'h-7 rounded border px-2 text-[11px] font-medium',
                                  host.enabled
                                    ? 'border-[var(--border-completed)] bg-[var(--bg-completed-tint)] text-[var(--color-completed)]'
                                    : 'border-[var(--border-subtle)] bg-[var(--bg-surface-2)] text-[var(--text-muted)]',
                                )}
                              >
                                {host.enabled ? t('hosts.enabled') : t('hosts.disabled')}
                              </button>

                              <button
                                type="button"
                                disabled={isBusy || !host.enabled}
                                onClick={() => handleReconnect(host)}
                                className="flex h-7 w-7 items-center justify-center rounded border border-[var(--border-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-40"
                                title={t('hosts.reconnect')}
                                aria-label={t('hosts.reconnect')}
                              >
                                <RefreshCw className={clsx('h-3.5 w-3.5', isBusy && 'animate-spin')} />
                              </button>

                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => startEdit(host)}
                                className="flex h-7 w-7 items-center justify-center rounded border border-[var(--border-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                                title={t('hosts.editHost')}
                                aria-label={t('hosts.editHost')}
                              >
                                <Edit3 className="h-3.5 w-3.5" />
                              </button>

                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => setDeleteTarget(host)}
                                className="flex h-7 w-7 items-center justify-center rounded border border-[var(--border-subtle)] text-[var(--text-muted)] hover:border-[var(--border-error)] hover:bg-[var(--bg-error-tint)] hover:text-[var(--color-error)]"
                                title={t('hosts.deleteHost')}
                                aria-label={t('hosts.deleteHost')}
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}

                {tab === 'import' && (
                  <div>
                    <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-5 py-2.5 text-[12px] text-[var(--text-secondary)]">
                      <span>{t('hosts.sshMuxHint')}</span>
                      <button
                        type="button"
                        onClick={() => void loadSshConfig()}
                        disabled={loadingCandidates}
                        className="inline-flex h-7 items-center gap-1 rounded px-2 text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      >
                        <RefreshCw
                          className={clsx('h-3 w-3', loadingCandidates && 'animate-spin')}
                        />
                        <span>{t('common.refresh')}</span>
                      </button>
                    </div>

                    {loadingCandidates ? (
                      <div className="flex items-center justify-center gap-2 py-12 text-[12px] text-[var(--text-muted)]">
                        <Loader2 className="h-4 w-4 animate-spin" />
                        <span>{t('hosts.scanningSshConfig')}</span>
                      </div>
                    ) : candidates.length === 0 ? (
                      <div className="py-12 text-center text-[12px] text-[var(--text-muted)]">
                        {t('hosts.noSshCandidates')}
                      </div>
                    ) : (
                      <div className="divide-y divide-[var(--border-subtle)]">
                        {candidates.map((c) => (
                          <div
                            key={c.alias}
                            className="flex items-center justify-between gap-3 px-5 py-3"
                          >
                            <div className="min-w-0">
                              <div className="font-mono-code text-[13px] font-medium text-[var(--text-primary)]">
                                {c.alias}
                              </div>
                              <div className="mt-0.5 truncate font-mono-code text-[11px] text-[var(--text-muted)]">
                                {c.user ? `${c.user}@` : ''}
                                {c.hostname || c.alias}
                                {c.port ? `:${c.port}` : ''}
                              </div>
                            </div>

                            {c.alreadyAdded ? (
                              <span className="inline-flex h-7 items-center gap-1 rounded bg-[var(--bg-surface-2)] px-2.5 text-[11px] font-medium text-[var(--text-muted)]">
                                <Check className="h-3 w-3 text-[var(--color-completed)]" />
                                <span>{t('hosts.alreadyAdded')}</span>
                              </span>
                            ) : (
                              <button
                                type="button"
                                disabled={importingAlias === c.alias}
                                onClick={() => void handleImportCandidate(c)}
                                className="inline-flex h-7 items-center gap-1 rounded bg-[var(--bg-accent-tint)] px-2.5 text-[11px] font-medium text-[var(--color-accent)] hover:bg-[var(--color-accent)] hover:text-[var(--color-accent-fg)] disabled:opacity-50"
                              >
                                {importingAlias === c.alias ? (
                                  <Loader2 className="h-3 w-3 animate-spin" />
                                ) : (
                                  <Download className="h-3 w-3" />
                                )}
                                <span>{t('hosts.importOneClick')}</span>
                              </button>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {tab === 'add' && (
                  <form onSubmit={handleSubmitForm} className="space-y-4 px-5 py-5">
                    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                      <div>
                        <label className="mb-1.5 block text-[12px] font-medium text-[var(--text-secondary)]">
                          {t('hosts.fieldName')}
                        </label>
                        <input
                          type="text"
                          value={name}
                          onChange={(e) => setName(e.target.value)}
                          placeholder={t('hosts.fieldNamePlaceholder')}
                          className="h-8 w-full rounded border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-2.5 text-[13px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--color-accent)] focus:outline-none"
                        />
                      </div>

                      <div>
                        <label className="mb-1.5 block text-[12px] font-medium text-[var(--text-secondary)]">
                          {t('hosts.fieldSshHost')}
                        </label>
                        <input
                          type="text"
                          value={sshHost}
                          onChange={(e) => setSshHost(e.target.value)}
                          placeholder={t('hosts.fieldSshHostPlaceholder')}
                          className="h-8 w-full rounded border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-2.5 font-mono-code text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--color-accent)] focus:outline-none"
                        />
                      </div>

                      <div>
                        <label className="mb-1.5 block text-[12px] font-medium text-[var(--text-secondary)]">
                          {t('hosts.fieldUser')}
                        </label>
                        <input
                          type="text"
                          value={sshUser}
                          onChange={(e) => setSshUser(e.target.value)}
                          placeholder={t('hosts.fieldUserPlaceholder')}
                          className="h-8 w-full rounded border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-2.5 font-mono-code text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--color-accent)] focus:outline-none"
                        />
                      </div>

                      <div>
                        <label className="mb-1.5 block text-[12px] font-medium text-[var(--text-secondary)]">
                          {t('hosts.fieldPort')}
                        </label>
                        <input
                          type="number"
                          min={1}
                          max={65535}
                          value={sshPort}
                          onChange={(e) => setSshPort(e.target.value)}
                          placeholder="22"
                          className="h-8 w-full rounded border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-2.5 font-mono-code text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--color-accent)] focus:outline-none tabular-nums"
                        />
                      </div>
                    </div>

                    <p className="text-[11px] text-[var(--text-muted)]">
                      {t('hosts.sshHint')}
                    </p>

                    {formError && (
                      <div className="rounded border border-[var(--border-error)] bg-[var(--bg-error-tint)] px-3 py-2 text-[12px] text-[var(--color-error)]">
                        {formError}
                      </div>
                    )}

                    <div className="flex items-center justify-end gap-2 pt-2">
                      {editingHostId && (
                        <button
                          type="button"
                          onClick={() => {
                            resetForm();
                            setTab('hosts');
                          }}
                          className="h-8 rounded px-3 text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                        >
                          {t('hosts.cancelEdit')}
                        </button>
                      )}
                      <button
                        type="submit"
                        disabled={saving}
                        className="inline-flex h-8 items-center gap-1.5 rounded bg-[var(--color-accent)] px-3.5 text-[12px] font-medium text-[var(--color-accent-fg)] hover:bg-[var(--color-accent-hover)] disabled:opacity-50"
                      >
                        <Plus className="h-3.5 w-3.5" />
                        <span>
                          {saving
                            ? t('common.saving')
                            : editingHostId
                              ? t('hosts.saveChanges')
                              : t('hosts.addHost')}
                        </span>
                      </button>
                    </div>
                  </form>
                )}
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        title={t('hosts.deleteDialogTitle')}
        description={t('hosts.deleteDialogDesc')}
        detail={deleteTarget ? `${deleteTarget.name} (${deleteTarget.sshHost || deleteTarget.id})` : undefined}
        confirmLabel={t('hosts.deleteDialogConfirm')}
        tone="danger"
        busy={deleting}
        onConfirm={handleConfirmDelete}
        onCancel={() => setDeleteTarget(null)}
      />
    </>
  );
}
