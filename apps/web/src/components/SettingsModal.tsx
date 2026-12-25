import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import clsx from 'clsx';
import {
  Archive,
  Bell,
  CheckCircle2,
  Loader2,
  Monitor,
  Moon,
  Send,
  Settings,
  Sun,
  Volume2,
  X,
  AlertCircle,
} from 'lucide-react';
import {
  DEFAULT_CONVERSATION_RETENTION_DAYS,
  isPersistentConversationSource,
  type AppSettings,
  type ArchiveStaleRequest,
  type ArchiveStaleResponse,
  type PaneInfo,
  type TestWebhookResponse,
} from '@agent-monitor/shared';
import type { ThemeMode } from '../hooks/useTheme';
import { useI18n } from '../hooks/useI18n';
import { api } from '../utils/api';
import { playAttentionChime, playCompletedChime } from '../utils/sound';

const RETENTION_PRESETS = [1, 3, 7, 14, 30, 0] as const;

interface SettingsModalProps {
  open: boolean;
  settings: AppSettings;
  allPanes?: PaneInfo[];
  themeMode: ThemeMode;
  keepTerminalDark: boolean;
  onSetThemeMode: (mode: ThemeMode) => void;
  onSetKeepTerminalDark: (keep: boolean) => void;
  onSaveSettings: (next: AppSettings) => Promise<void>;
  onArchiveStale?: (req: ArchiveStaleRequest) => Promise<ArchiveStaleResponse>;
  onClose: () => void;
}

export function SettingsModal({
  open,
  settings,
  allPanes = [],
  themeMode,
  keepTerminalDark,
  onSetThemeMode,
  onSetKeepTerminalDark,
  onSaveSettings,
  onArchiveStale,
  onClose,
}: SettingsModalProps) {
  const { t } = useI18n();
  const [draft, setDraft] = useState<AppSettings>(settings);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [archivingStale, setArchivingStale] = useState(false);
  const [openedAt, setOpenedAt] = useState(() => Date.now());
  const [testingWebhook, setTestingWebhook] = useState(false);
  const [webhookResult, setWebhookResult] = useState<TestWebhookResponse | null>(null);
  const [notifPerm, setNotifPerm] = useState<NotificationPermission>(() =>
    typeof Notification !== 'undefined' ? Notification.permission : 'denied',
  );
  const wasOpenRef = useRef(false);

  // Initialize draft ONLY on closed -> open transition so live WS ticks never wipe user edits
  useEffect(() => {
    const justOpened = open && !wasOpenRef.current;
    wasOpenRef.current = open;
    if (!justOpened) return;

    setDraft(settings);
    setOpenedAt(Date.now());
    setSaveError(null);
    setWebhookResult(null);
    if (typeof Notification !== 'undefined') {
      setNotifPerm(Notification.permission);
    }
  }, [open, settings]);

  const retentionDays = draft.conversationRetentionDays ?? DEFAULT_CONVERSATION_RETENTION_DAYS;

  const staleCandidateCount = useMemo(() => {
    const cutoffMs =
      retentionDays === 0 ? Number.POSITIVE_INFINITY : openedAt - retentionDays * 86_400_000;
    let count = 0;
    for (const pane of allPanes) {
      if (!isPersistentConversationSource(pane.sourceKind)) continue;
      if (pane.archived || pane.pinned) continue;
      if (pane.antigravityAppMeta?.isOpenInApp) continue;
      const isLive =
        pane.status === 'running' ||
        pane.status === 'needs_attention' ||
        pane.status === 'monitoring' ||
        Boolean(pane.goalProgress?.active);
      if (isLive) continue;
      if (retentionDays > 0) {
        const recencyTs = Math.max(
          pane.lastCompletedAt ?? 0,
          pane.latestReply?.capturedAt ?? 0,
          pane.lastActivityAt ?? 0,
          pane.lastPromptAt ?? 0,
        );
        if (recencyTs <= 0 || recencyTs >= cutoffMs) continue;
      }
      count += 1;
    }
    return count;
  }, [allPanes, openedAt, retentionDays]);

  const handleArchiveStaleNow = async () => {
    if (!onArchiveStale || archivingStale) return;
    setArchivingStale(true);
    try {
      await onArchiveStale({ olderThanDays: retentionDays });
      setOpenedAt(Date.now());
    } finally {
      setArchivingStale(false);
    }
  };

  // Separate Escape listener
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  const handleRequestBrowserPermission = async () => {
    if (typeof Notification === 'undefined') return;
    try {
      const perm = await Notification.requestPermission();
      setNotifPerm(perm);
      if (perm === 'granted') {
        setDraft((prev) => ({ ...prev, browserNotificationsEnabled: true }));
      }
    } catch {
      // ignore
    }
  };

  const toggleWebhookEvent = (ev: 'needs_attention' | 'completed') => {
    setDraft((prev) => {
      const exists = prev.webhookEvents.includes(ev);
      const nextEvents = exists
        ? prev.webhookEvents.filter((x) => x !== ev)
        : [...prev.webhookEvents, ev];
      return { ...prev, webhookEvents: nextEvents };
    });
  };

  const handleTestWebhook = async () => {
    setTestingWebhook(true);
    setWebhookResult(null);
    try {
      // Persist current webhook fields before testing so test uses the latest URL
      await onSaveSettings(draft);
      const res = await api.testWebhook();
      setWebhookResult(res);
    } catch (err) {
      setWebhookResult({
        ok: false,
        error: err instanceof Error ? err.message : t('settings.webhookTestFailed'),
      });
    } finally {
      setTestingWebhook(false);
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setSaveError(null);
    try {
      await onSaveSettings(draft);
      onClose();
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : t('settings.saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <AnimatePresence>
      {open && (
        <div
          className="fixed inset-0 z-40 flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="am-settings-title"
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
            className="relative z-10 flex max-h-[88vh] w-full max-w-xl flex-col overflow-hidden rounded-lg border border-[var(--border-hover)] bg-[var(--bg-surface-1)]"
            style={{ boxShadow: 'var(--shadow-floating)' }}
          >
            {/* Header */}
            <div className="flex shrink-0 items-center justify-between border-b border-[var(--border-subtle)] px-5 py-3.5">
              <div className="flex items-center gap-2">
                <Settings className="h-4 w-4 text-[var(--color-accent)]" strokeWidth={1.8} />
                <h2
                  id="am-settings-title"
                  className="text-[14px] font-semibold text-[var(--text-primary)]"
                >
                  {t('settings.title')}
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

            <form onSubmit={handleSubmit} className="flex min-h-0 flex-1 flex-col">
              <div className="min-h-0 flex-1 divide-y divide-[var(--border-subtle)] overflow-y-auto">
                {/* Section 1: Appearance & Terminal Theme */}
                <div className="space-y-3 px-5 py-4">
                  <h3 className="text-[12px] font-semibold text-[var(--text-primary)]">
                    {t('settings.secAppearance')}
                  </h3>

                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[12px] text-[var(--text-secondary)]">
                      {t('settings.uiTheme')}
                    </span>
                    <div className="flex items-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-0.5">
                      {(
                        [
                          { id: 'dark', label: t('settings.themeDark'), icon: Moon },
                          { id: 'light', label: t('settings.themeLight'), icon: Sun },
                          { id: 'system', label: t('settings.themeSystem'), icon: Monitor },
                        ] as const
                      ).map((opt) => {
                        const Icon = opt.icon;
                        const active = themeMode === opt.id;
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            onClick={() => onSetThemeMode(opt.id)}
                            className={clsx(
                              'inline-flex h-7 items-center gap-1.5 rounded px-2.5 text-[12px] font-medium',
                              active
                                ? 'bg-[var(--bg-surface-2)] text-[var(--text-primary)]'
                                : 'text-[var(--text-muted)] hover:text-[var(--text-secondary)]',
                            )}
                          >
                            <Icon className="h-3.5 w-3.5" />
                            <span>{opt.label}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <label className="flex cursor-pointer items-center justify-between gap-3">
                    <div>
                      <div className="text-[12px] font-medium text-[var(--text-primary)]">
                        {t('settings.keepTermDark')}
                      </div>
                      <div className="text-[11px] text-[var(--text-muted)]">
                        {t('settings.keepTermDarkHint')}
                      </div>
                    </div>
                    <input
                      type="checkbox"
                      checked={keepTerminalDark}
                      onChange={(e) => onSetKeepTerminalDark(e.target.checked)}
                      className="h-4 w-4 accent-[var(--color-accent)]"
                    />
                  </label>
                </div>

                {/* Section 2: Polling & State Timing */}
                <div className="space-y-3 px-5 py-4">
                  <h3 className="text-[12px] font-semibold text-[var(--text-primary)]">
                    {t('settings.secPolling')}
                  </h3>

                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                    <div>
                      <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                        {t('settings.pollInterval')}
                      </label>
                      <input
                        type="number"
                        min={500}
                        max={30000}
                        step={250}
                        value={draft.pollIntervalMs}
                        onChange={(e) =>
                          setDraft((p) => ({
                            ...p,
                            pollIntervalMs: Math.max(500, Number(e.target.value) || 2000),
                          }))
                        }
                        className="h-8 w-full rounded border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-2.5 font-mono-code text-[12px] text-[var(--text-primary)] tabular-nums focus:border-[var(--color-accent)] focus:outline-none"
                      />
                    </div>

                    <div>
                      <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                        {t('settings.silenceThreshold')}
                      </label>
                      <input
                        type="number"
                        min={1000}
                        max={60000}
                        step={500}
                        value={draft.silenceThresholdMs}
                        onChange={(e) =>
                          setDraft((p) => ({
                            ...p,
                            silenceThresholdMs: Math.max(1000, Number(e.target.value) || 4000),
                          }))
                        }
                        className="h-8 w-full rounded border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-2.5 font-mono-code text-[12px] text-[var(--text-primary)] tabular-nums focus:border-[var(--color-accent)] focus:outline-none"
                      />
                    </div>

                    <div>
                      <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                        {t('settings.autoReadDelay')}
                      </label>
                      <input
                        type="number"
                        min={0}
                        max={30000}
                        step={500}
                        value={draft.autoMarkReadDelayMs}
                        onChange={(e) => {
                          const raw = e.target.value;
                          const parsed = raw === '' ? 0 : Number(raw);
                          setDraft((p) => ({
                            ...p,
                            autoMarkReadDelayMs: Number.isFinite(parsed)
                              ? Math.max(0, Math.min(30000, Math.round(parsed)))
                              : 0,
                          }));
                        }}
                        className="h-8 w-full rounded border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-2.5 font-mono-code text-[12px] text-[var(--text-primary)] tabular-nums focus:border-[var(--color-accent)] focus:outline-none"
                      />
                    </div>
                  </div>
                  <p className="text-[11px] text-[var(--text-muted)]">
                    {t('settings.autoReadDelayHint')}
                  </p>
                </div>

                {/* Section 2.5: Conversation Lifecycle & Auto-Archive */}
                <div data-settings-lifecycle="true" className="space-y-3 px-5 py-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-[12px] font-semibold text-[var(--text-primary)]">
                      {t('settings.secLifecycle')}
                    </h3>
                    {onArchiveStale && (
                      <button
                        type="button"
                        data-settings-archive-stale-btn="true"
                        disabled={archivingStale || staleCandidateCount === 0}
                        onClick={() => void handleArchiveStaleNow()}
                        className="inline-flex h-7 items-center gap-1.5 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] px-2.5 text-[11px] font-medium text-[var(--text-primary)] transition-colors hover:border-[var(--border-hover)] hover:bg-[var(--bg-elevated)] disabled:opacity-45 tabular-nums"
                      >
                        {archivingStale ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : (
                          <Archive className="h-3 w-3" />
                        )}
                        <span>
                          {archivingStale
                            ? t('settings.archivingStale')
                            : retentionDays > 0
                              ? t('settings.archiveStaleNow', {
                                  days: retentionDays,
                                  count: staleCandidateCount,
                                })
                              : t('settings.archiveIdleNow', { count: staleCandidateCount })}
                        </span>
                      </button>
                    )}
                  </div>

                  <div className="space-y-1.5">
                    <div className="text-[11.5px] text-[var(--text-secondary)]">
                      {t('settings.retentionLabel')}
                    </div>
                    <div
                      role="radiogroup"
                      aria-label={t('settings.retentionLabel')}
                      className="flex flex-wrap items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-1"
                    >
                      {RETENTION_PRESETS.map((days) => {
                        const active = retentionDays === days;
                        const label =
                          days === 0
                            ? t('settings.retentionNever')
                            : days === DEFAULT_CONVERSATION_RETENTION_DAYS
                              ? t('settings.retentionDaysDefault', { days })
                              : t('settings.retentionDays', { days });
                        return (
                          <button
                            key={days}
                            type="button"
                            role="radio"
                            aria-checked={active}
                            data-retention-preset={days}
                            onClick={() =>
                              setDraft((p) => ({
                                ...p,
                                conversationRetentionDays: days,
                              }))
                            }
                            className={clsx(
                              'inline-flex h-7 items-center justify-center rounded px-2.5 text-[11.5px] font-medium whitespace-nowrap transition-colors tabular-nums',
                              active
                                ? 'border border-[var(--border-accent)] bg-[var(--bg-accent-tint)] text-[var(--color-accent)]'
                                : 'border border-transparent text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
                            )}
                          >
                            {label}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <p className="text-[11px] leading-relaxed text-[var(--text-muted)]">
                    {t('settings.retentionHint')}
                  </p>
                </div>

                {/* Section 3: Sound & Browser Notifications */}
                <div className="space-y-3 px-5 py-4">
                  <h3 className="text-[12px] font-semibold text-[var(--text-primary)]">
                    {t('settings.secSoundNotif')}
                  </h3>

                  <div className="flex items-center justify-between gap-3">
                    <label className="flex flex-1 cursor-pointer items-center gap-2.5">
                      <input
                        type="checkbox"
                        checked={draft.soundEnabled}
                        onChange={(e) =>
                          setDraft((p) => ({ ...p, soundEnabled: e.target.checked }))
                        }
                        className="h-4 w-4 accent-[var(--color-accent)]"
                      />
                      <span className="text-[12px] text-[var(--text-primary)]">
                        {t('settings.soundAlerts')}
                      </span>
                    </label>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={playCompletedChime}
                        className="inline-flex h-7 items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] px-2 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                      >
                        <Volume2 className="h-3 w-3" />
                        <span>{t('settings.chimeCompleted')}</span>
                      </button>
                      <button
                        type="button"
                        onClick={playAttentionChime}
                        className="inline-flex h-7 items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] px-2 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                      >
                        <Volume2 className="h-3 w-3" />
                        <span>{t('settings.chimeAttention')}</span>
                      </button>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <label className="flex flex-1 cursor-pointer items-center gap-2.5">
                      <input
                        type="checkbox"
                        checked={draft.browserNotificationsEnabled}
                        onChange={(e) =>
                          setDraft((p) => ({
                            ...p,
                            browserNotificationsEnabled: e.target.checked,
                          }))
                        }
                        className="h-4 w-4 accent-[var(--color-accent)]"
                      />
                      <div>
                        <div className="text-[12px] text-[var(--text-primary)]">
                          {t('settings.browserNotif')}
                        </div>
                        <div className="text-[11px] text-[var(--text-muted)]">
                          {t('settings.permPrefix')}
                          {notifPerm === 'granted'
                            ? t('settings.permGranted')
                            : notifPerm === 'denied'
                              ? t('settings.permDenied')
                              : t('settings.permDefault')}
                        </div>
                      </div>
                    </label>

                    {typeof Notification !== 'undefined' && notifPerm !== 'granted' && (
                      <button
                        type="button"
                        onClick={() => void handleRequestBrowserPermission()}
                        className="inline-flex h-7 items-center gap-1 rounded border border-[var(--border-accent)] bg-[var(--bg-accent-tint)] px-2.5 text-[11px] font-medium text-[var(--color-accent)] hover:bg-[var(--color-accent)] hover:text-[var(--color-accent-fg)]"
                      >
                        <Bell className="h-3 w-3" />
                        <span>{t('settings.requestPerm')}</span>
                      </button>
                    )}
                  </div>
                </div>

                {/* Section 4: Webhook */}
                <div className="space-y-3 px-5 py-4">
                  <div className="flex items-center justify-between">
                    <h3 className="text-[12px] font-semibold text-[var(--text-primary)]">
                      {t('settings.secWebhook')}
                    </h3>
                    <label className="flex cursor-pointer items-center gap-1.5 text-[12px] text-[var(--text-secondary)]">
                      <input
                        type="checkbox"
                        checked={draft.webhookEnabled}
                        onChange={(e) =>
                          setDraft((p) => ({ ...p, webhookEnabled: e.target.checked }))
                        }
                        className="h-4 w-4 accent-[var(--color-accent)]"
                      />
                      <span>{t('settings.enable')}</span>
                    </label>
                  </div>

                  <div>
                    <input
                      type="url"
                      value={draft.webhookUrl}
                      onChange={(e) => setDraft((p) => ({ ...p, webhookUrl: e.target.value }))}
                      placeholder="https://open.feishu.cn/open-apis/bot/v2/hook/..."
                      className="h-8 w-full rounded border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-2.5 font-mono-code text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--color-accent)] focus:outline-none"
                    />
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-4 text-[12px] text-[var(--text-secondary)]">
                      <label className="flex cursor-pointer items-center gap-1.5">
                        <input
                          type="checkbox"
                          checked={draft.webhookEvents.includes('needs_attention')}
                          onChange={() => toggleWebhookEvent('needs_attention')}
                          className="h-3.5 w-3.5 accent-[var(--color-accent)]"
                        />
                        <span>{t('settings.webhookOnAttention')}</span>
                      </label>
                      <label className="flex cursor-pointer items-center gap-1.5">
                        <input
                          type="checkbox"
                          checked={draft.webhookEvents.includes('completed')}
                          onChange={() => toggleWebhookEvent('completed')}
                          className="h-3.5 w-3.5 accent-[var(--color-accent)]"
                        />
                        <span>{t('settings.webhookOnCompleted')}</span>
                      </label>
                    </div>

                    <button
                      type="button"
                      disabled={testingWebhook || !draft.webhookUrl.trim()}
                      onClick={() => void handleTestWebhook()}
                      className="inline-flex h-7 items-center gap-1.5 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] px-2.5 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--border-hover)] disabled:opacity-45"
                    >
                      {testingWebhook ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <Send className="h-3 w-3" />
                      )}
                      <span>{t('settings.testWebhook')}</span>
                    </button>
                  </div>

                  {webhookResult && (
                    <div
                      className={clsx(
                        'flex items-center gap-2 rounded border px-3 py-2 text-[12px]',
                        webhookResult.ok
                          ? 'border-[var(--border-completed)] bg-[var(--bg-completed-tint)] text-[var(--color-completed)]'
                          : 'border-[var(--border-error)] bg-[var(--bg-error-tint)] text-[var(--color-error)]',
                      )}
                    >
                      {webhookResult.ok ? (
                        <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                      ) : (
                        <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                      )}
                      <span>
                        {webhookResult.ok
                          ? t('settings.webhookOk', { code: webhookResult.statusCode ?? 200 })
                          : webhookResult.error ||
                            t('settings.webhookErr', { code: webhookResult.statusCode ?? 'ERR' })}
                      </span>
                    </div>
                  )}
                </div>
              </div>

              {/* Footer */}
              <div className="flex shrink-0 items-center justify-between gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-surface-2)] px-5 py-3">
                <div className="text-[12px] text-[var(--color-error)]">{saveError || ''}</div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={onClose}
                    className="h-8 rounded px-3 text-[12px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  >
                    {t('common.cancel')}
                  </button>
                  <button
                    type="submit"
                    disabled={saving}
                    className="h-8 rounded bg-[var(--color-accent)] px-4 text-[12px] font-medium text-[var(--color-accent-fg)] hover:bg-[var(--color-accent-hover)] disabled:opacity-50"
                  >
                    {saving ? t('common.saving') : t('settings.saveBtn')}
                  </button>
                </div>
              </div>
            </form>
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
}
