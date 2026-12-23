import { AnimatePresence, motion } from 'framer-motion';
import { AlertCircle, ArrowRight, Bell, CheckCircle2, Info, X } from 'lucide-react';
import type { ToastNotification } from '../hooks/useMonitorStore';
import { useI18n } from '../hooks/useI18n';

interface ToastStackProps {
  toasts: ToastNotification[];
  isMobile: boolean;
  onDismiss: (id: string) => void;
  onSelectPane: (paneKey: string) => void;
}

export function ToastStack({ toasts, isMobile, onDismiss, onSelectPane }: ToastStackProps) {
  const { t } = useI18n();
  return (
    <div
      className={
        isMobile
          ? 'pointer-events-none fixed inset-x-3 top-14 z-50 flex flex-col gap-2'
          : 'pointer-events-none fixed right-4 bottom-4 z-50 flex w-[348px] flex-col gap-2'
      }
      aria-live="polite"
    >
      <AnimatePresence initial={false}>
        {toasts.map((toast) => {
          const isAttention = toast.kind === 'needs_attention';
          const isCompleted = toast.kind === 'completed';
          const isError = toast.kind === 'error';

          const badgeText = isAttention
            ? t('toast.needs_attention')
            : isCompleted
              ? t('toast.completed')
              : isError
                ? t('toast.error')
                : t('toast.info');

          const iconColor = isAttention
            ? 'text-[var(--color-attention)]'
            : isCompleted
              ? 'text-[var(--color-completed)]'
              : isError
                ? 'text-[var(--color-error)]'
                : 'text-[var(--color-running)]';

          const Icon = isAttention
            ? Bell
            : isCompleted
              ? CheckCircle2
              : isError
                ? AlertCircle
                : Info;

          return (
            <motion.div
              key={toast.id}
              layout
              initial={{ opacity: 0, y: isMobile ? -12 : 16, scale: 0.97 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, x: isMobile ? 0 : 24, y: isMobile ? -8 : 0, scale: 0.96 }}
              transition={{ type: 'spring', stiffness: 460, damping: 34 }}
              className="pointer-events-auto overflow-hidden rounded-lg border border-[var(--border-hover)] bg-[var(--bg-surface-1)]"
              style={{ boxShadow: 'var(--shadow-floating)' }}
            >
              <div className="flex items-start gap-2.5 p-3">
                <Icon className={`mt-0.5 h-4 w-4 shrink-0 ${iconColor}`} strokeWidth={1.8} />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className={`text-[11px] font-semibold ${iconColor}`}>{badgeText}</span>
                    {toast.subtitle && (
                      <span className="truncate font-mono-code text-[11px] text-[var(--text-muted)]">
                        {toast.subtitle}
                      </span>
                    )}
                  </div>
                  <div className="mt-0.5 truncate text-[13px] font-medium text-[var(--text-primary)]">
                    {toast.title}
                  </div>
                  {toast.preview && (
                    <p className="mt-1 line-clamp-2 text-[12px] text-[var(--text-secondary)]">
                      {toast.preview}
                    </p>
                  )}
                  {toast.paneKey && (
                    <div className="mt-2 flex items-center justify-end">
                      <button
                        type="button"
                        onClick={() => {
                          onSelectPane(toast.paneKey!);
                          onDismiss(toast.id);
                        }}
                        className="inline-flex h-7 items-center gap-1 rounded bg-[var(--bg-accent-tint)] px-2.5 text-[12px] font-medium text-[var(--color-accent)] hover:bg-[var(--color-accent)] hover:text-[var(--color-accent-fg)]"
                      >
                        <span>{t('toast.view')}</span>
                        <ArrowRight className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => onDismiss(toast.id)}
                  className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  aria-label={t('toast.dismiss')}
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            </motion.div>
          );
        })}
      </AnimatePresence>
    </div>
  );
}
