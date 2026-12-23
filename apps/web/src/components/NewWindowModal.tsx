import { useEffect, useRef, useState, type FormEvent } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import clsx from 'clsx';
import { PlusSquare, Terminal, X } from 'lucide-react';
import type { HostInfo } from '@agent-monitor/shared';
import { useI18n } from '../hooks/useI18n';
import { localizeHostName } from '../i18n';
import { api } from '../utils/api';

interface NewWindowModalProps {
  open: boolean;
  hosts: HostInfo[];
  initialHostId: string;
  initialSessionName: string;
  onClose: () => void;
  onCreated: () => Promise<void>;
  onFeedback: (kind: 'info' | 'error', title: string, preview?: string) => void;
}

const AGENT_PRESETS = [
  { id: 'agy', label: 'agy', command: 'agy', defaultWin: 'agy' },
  { id: 'agy2', label: 'agy2', command: 'agy2', defaultWin: 'agy2' },
  { id: 'claude', label: 'claude', command: 'claude', defaultWin: 'claude' },
  { id: 'codex', label: 'codex', command: 'codex', defaultWin: 'codex' },
  { id: 'shell', label: 'Shell', command: '', defaultWin: 'shell' },
] as const;

export function NewWindowModal({
  open,
  hosts,
  initialHostId,
  initialSessionName,
  onClose,
  onCreated,
  onFeedback,
}: NewWindowModalProps) {
  const { locale, t } = useI18n();
  const [hostId, setHostId] = useState(initialHostId);
  const [sessionName, setSessionName] = useState(initialSessionName);
  const [preset, setPreset] = useState<(typeof AGENT_PRESETS)[number]['id']>('agy');
  const [windowName, setWindowName] = useState('agy');
  const [cwd, setCwd] = useState('');
  const [command, setCommand] = useState('agy');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const wasOpenRef = useRef(false);

  // Initialize form ONLY when modal transitions from closed -> open
  useEffect(() => {
    const justOpened = open && !wasOpenRef.current;
    wasOpenRef.current = open;
    if (!justOpened) return;

    setHostId(initialHostId || hosts[0]?.id || 'local');
    setSessionName(initialSessionName);
    setPreset('agy');
    setWindowName('agy');
    setCommand('agy');
    setCwd('');
    setError(null);
  }, [open, initialHostId, initialSessionName, hosts]);

  // Separate Escape listener so callback updates never touch form fields
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  const handleSelectPreset = (id: (typeof AGENT_PRESETS)[number]['id']) => {
    const found = AGENT_PRESETS.find((p) => p.id === id);
    if (!found) return;
    setPreset(id);
    setCommand(found.command);
    setWindowName(found.defaultWin);
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!sessionName.trim()) {
      setError(t('newWin.errSessionRequired'));
      return;
    }

    setSubmitting(true);
    try {
      await api.newWindow({
        hostId,
        sessionName: sessionName.trim(),
        windowName: windowName.trim() || undefined,
        cwd: cwd.trim() || undefined,
        command: command.trim() || undefined,
      });
      await onCreated();
      onFeedback(
        'info',
        t('newWin.created'),
        `${sessionName.trim()} · ${command.trim() || 'Shell'}`,
      );
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('newWin.createFailed'));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <AnimatePresence>
      {open && (
        <div
          className="fixed inset-0 z-40 flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="am-newwin-title"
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
            className="relative z-10 w-full max-w-md overflow-hidden rounded-lg border border-[var(--border-hover)] bg-[var(--bg-surface-1)]"
            style={{ boxShadow: 'var(--shadow-floating)' }}
          >
            <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-5 py-3.5">
              <div className="flex items-center gap-2">
                <PlusSquare className="h-4 w-4 text-[var(--color-accent)]" strokeWidth={1.8} />
                <h2
                  id="am-newwin-title"
                  className="text-[14px] font-semibold text-[var(--text-primary)]"
                >
                  {t('newWin.title')}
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

            <form onSubmit={handleSubmit}>
              <div className="space-y-4 px-5 py-4">
                {/* Preset launcher chips */}
                <div>
                  <label className="mb-1.5 block text-[12px] font-medium text-[var(--text-secondary)]">
                    {t('newWin.presets')}
                  </label>
                  <div className="flex flex-wrap gap-1.5">
                    {AGENT_PRESETS.map((p) => (
                      <button
                        key={p.id}
                        type="button"
                        onClick={() => handleSelectPreset(p.id)}
                        className={clsx(
                          'inline-flex h-7 items-center gap-1 rounded border px-2.5 font-mono-code text-[12px] font-medium',
                          preset === p.id
                            ? 'border-[var(--border-accent)] bg-[var(--bg-accent-tint)] text-[var(--color-accent)]'
                            : 'border-[var(--border-subtle)] bg-[var(--bg-surface-2)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                        )}
                      >
                        <Terminal className="h-3 w-3" />
                        <span>{p.label}</span>
                      </button>
                    ))}
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="mb-1 block text-[12px] font-medium text-[var(--text-secondary)]">
                      {t('newWin.targetHost')}
                    </label>
                    <select
                      value={hostId}
                      onChange={(e) => setHostId(e.target.value)}
                      className="h-8 w-full rounded border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-2 text-[12px] text-[var(--text-primary)] focus:border-[var(--color-accent)] focus:outline-none"
                    >
                      {hosts.map((h) => (
                        <option key={h.id} value={h.id}>
                          {localizeHostName(h.name, h.isLocal, locale)}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="mb-1 block text-[12px] font-medium text-[var(--text-secondary)]">
                      {t('newWin.sessionLabel')}
                    </label>
                    <input
                      type="text"
                      value={sessionName}
                      onChange={(e) => setSessionName(e.target.value)}
                      placeholder={t('newWin.sessionPlaceholder')}
                      className="h-8 w-full rounded border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-2.5 font-mono-code text-[12px] text-[var(--text-primary)] focus:border-[var(--color-accent)] focus:outline-none"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="mb-1 block text-[12px] font-medium text-[var(--text-secondary)]">
                      {t('newWin.windowLabel')}
                    </label>
                    <input
                      type="text"
                      value={windowName}
                      onChange={(e) => setWindowName(e.target.value)}
                      placeholder="agy"
                      className="h-8 w-full rounded border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-2.5 font-mono-code text-[12px] text-[var(--text-primary)] focus:border-[var(--color-accent)] focus:outline-none"
                    />
                  </div>

                  <div>
                    <label className="mb-1 block text-[12px] font-medium text-[var(--text-secondary)]">
                      {t('newWin.commandLabel')}
                    </label>
                    <input
                      type="text"
                      value={command}
                      onChange={(e) => setCommand(e.target.value)}
                      placeholder={t('newWin.commandPlaceholder')}
                      className="h-8 w-full rounded border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-2.5 font-mono-code text-[12px] text-[var(--text-primary)] focus:border-[var(--color-accent)] focus:outline-none"
                    />
                  </div>
                </div>

                <div>
                  <label className="mb-1 block text-[12px] font-medium text-[var(--text-secondary)]">
                    {t('newWin.cwdLabel')}
                  </label>
                  <input
                    type="text"
                    value={cwd}
                    onChange={(e) => setCwd(e.target.value)}
                    placeholder={t('newWin.cwdPlaceholder')}
                    className="h-8 w-full rounded border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-2.5 font-mono-code text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--color-accent)] focus:outline-none"
                  />
                </div>

                {error && (
                  <div className="rounded border border-[var(--border-error)] bg-[var(--bg-error-tint)] px-3 py-2 text-[12px] text-[var(--color-error)]">
                    {error}
                  </div>
                )}
              </div>

              <div className="flex items-center justify-end gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-surface-2)] px-5 py-3">
                <button
                  type="button"
                  onClick={onClose}
                  className="h-8 rounded px-3 text-[12px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  {t('common.cancel')}
                </button>
                <button
                  type="submit"
                  disabled={submitting}
                  className="h-8 rounded bg-[var(--color-accent)] px-4 text-[12px] font-medium text-[var(--color-accent-fg)] hover:bg-[var(--color-accent-hover)] disabled:opacity-50"
                >
                  {submitting ? t('newWin.submitting') : t('newWin.submit')}
                </button>
              </div>
            </form>
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
}
