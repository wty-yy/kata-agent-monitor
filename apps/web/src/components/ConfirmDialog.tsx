import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion } from 'framer-motion';
import { AlertTriangle, X } from 'lucide-react';
import { useI18n } from '../hooks/useI18n';

interface ConfirmDialogProps {
  open: boolean;
  title: string;
  description: string;
  detail?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  requireConfirmCheckLabel?: string;
  tone?: 'danger' | 'accent' | 'warning';
  busy?: boolean;
  testId?: string;
  portal?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

export function ConfirmDialog({
  open,
  title,
  description,
  detail,
  confirmLabel,
  cancelLabel,
  requireConfirmCheckLabel,
  tone = 'danger',
  busy = false,
  testId,
  portal = false,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const { t } = useI18n();
  const resolvedConfirmLabel = confirmLabel ?? t('common.confirm');
  const resolvedCancelLabel = cancelLabel ?? t('common.cancel');
  const [checked, setChecked] = useState(false);

  useEffect(() => {
    if (open) {
      setChecked(false);
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) {
        onCancel();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, busy, onCancel]);

  const confirmDisabled = busy || (Boolean(requireConfirmCheckLabel) && !checked);

  const iconToneClass =
    tone === 'danger'
      ? 'mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-[var(--border-error)] bg-[var(--bg-error-tint)] text-[var(--color-error)]'
      : tone === 'warning'
        ? 'mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-[var(--border-attention)] bg-[var(--bg-attention-tint)] text-[var(--color-attention)]'
        : 'mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-[var(--border-accent)] bg-[var(--bg-accent-tint)] text-[var(--color-accent)]';

  const confirmBtnClass =
    tone === 'danger'
      ? 'h-8 rounded bg-[var(--color-error)] px-3.5 text-[12px] font-medium text-white hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45'
      : tone === 'warning'
        ? 'h-8 rounded bg-[var(--color-attention)] px-3.5 text-[12px] font-medium text-white hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45'
        : 'h-8 rounded bg-[var(--color-accent)] px-3.5 text-[12px] font-medium text-[var(--color-accent-fg)] hover:bg-[var(--color-accent-hover)] disabled:cursor-not-allowed disabled:opacity-45';

  const content = (
    <AnimatePresence>
      {open && (
        <div
          data-testid={testId}
          className={`fixed inset-0 flex items-center justify-center p-4 ${portal ? 'z-[80]' : 'z-50'}`}
          role="dialog"
          aria-modal="true"
          aria-labelledby="am-confirm-title"
        >
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.14 }}
            className="fixed inset-0 bg-[var(--backdrop-overlay)]"
            onClick={() => !busy && onCancel()}
          />
          <motion.div
            initial={{ opacity: 0, scale: 0.97, y: 6 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.97, y: 4 }}
            transition={{ duration: 0.15, ease: 'easeOut' }}
            className="relative z-10 w-full max-w-md overflow-hidden rounded-lg border border-[var(--border-hover)] bg-[var(--bg-surface-1)]"
            style={{ boxShadow: 'var(--shadow-floating)' }}
          >
            <div className="flex items-start gap-3 px-5 pt-5 pb-4">
              <div className={iconToneClass}>
                <AlertTriangle className="h-4 w-4" strokeWidth={1.8} />
              </div>
              <div className="min-w-0 flex-1">
                <h2
                  id="am-confirm-title"
                  className="text-[14px] font-semibold text-[var(--text-primary)]"
                >
                  {title}
                </h2>
                <p className="mt-1 text-[13px] text-[var(--text-secondary)]">{description}</p>
                {detail && (
                  <p className="mt-2 truncate rounded bg-[var(--bg-inset)] px-2.5 py-1.5 font-mono-code text-[12px] text-[var(--text-secondary)] border border-[var(--border-subtle)]">
                    {detail}
                  </p>
                )}
                {requireConfirmCheckLabel && (
                  <label className="mt-3 flex cursor-pointer items-start gap-2 rounded-md border border-[var(--border-error)]/40 bg-[var(--bg-error-tint)]/35 px-2.5 py-2 text-[12px] leading-snug text-[var(--text-primary)] select-none">
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={busy}
                      onChange={(e) => setChecked(e.target.checked)}
                      className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-[var(--color-error)]"
                    />
                    <span>{requireConfirmCheckLabel}</span>
                  </label>
                )}
              </div>
              <button
                type="button"
                onClick={onCancel}
                disabled={busy}
                className="flex h-7 w-7 items-center justify-center rounded text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                aria-label={t('common.close')}
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="flex items-center justify-end gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-surface-2)] px-5 py-3">
              <button
                type="button"
                onClick={onCancel}
                disabled={busy}
                className="h-8 rounded px-3 text-[12px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                {resolvedCancelLabel}
              </button>
              <button
                type="button"
                onClick={onConfirm}
                disabled={confirmDisabled}
                className={confirmBtnClass}
              >
                {busy ? t('common.processing') : resolvedConfirmLabel}
              </button>
            </div>
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );

  if (portal && typeof document !== 'undefined') {
    return createPortal(content, document.body);
  }
  return content;
}
