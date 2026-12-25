import clsx from 'clsx';
import {
  CheckCircle2,
  Circle,
  Clock,
  Loader2,
  Pin,
  Radar,
  Target,
  Users,
  XCircle,
} from 'lucide-react';
import type {
  AgentKind,
  AttentionBucket,
  GoalProgress,
  GoalStepItem,
  HostConnectionState,
  PaneActivityStatus,
} from '@agent-monitor/shared';
import {
  getAgentBadgeClassName,
  getAgentBadgeTone,
  getAgentLabel,
  getGoalModeLabel,
  getStatusLabel,
} from '../utils/format';
import { useI18n } from '../hooks/useI18n';
import { localizeServerText } from '../i18n';

export function HostStatusDot({
  state,
  className,
}: {
  state: HostConnectionState;
  className?: string;
}) {
  const color =
    state === 'connected'
      ? 'bg-[var(--color-completed)]'
      : state === 'connecting'
        ? 'bg-[var(--color-attention)] am-pulse-attention'
        : state === 'error'
          ? 'bg-[var(--color-error)]'
          : 'bg-[var(--text-muted)]';
  return (
    <span
      className={clsx('inline-block h-2 w-2 shrink-0 rounded-full', color, className)}
      aria-hidden="true"
    />
  );
}

export function StatusLamp({
  status,
  unread,
  monitoringReplyUnread,
  pinned,
  bucket,
  showLabel = false,
  compact = false,
}: {
  status: PaneActivityStatus;
  unread?: boolean;
  monitoringReplyUnread?: boolean;
  pinned?: boolean;
  bucket?: AttentionBucket;
  showLabel?: boolean;
  compact?: boolean;
}) {
  const { locale } = useI18n();
  const isAttention = status === 'needs_attention' || bucket === 'needs_attention';
  const isRunning = !isAttention && status === 'running';
  const isDualMonitoringUnread =
    !isAttention &&
    !isRunning &&
    Boolean(monitoringReplyUnread) &&
    Boolean(unread) &&
    (status === 'monitoring' || bucket === 'monitoring' || bucket === 'unread_completed');
  const isUnreadCompleted =
    !isAttention &&
    !isDualMonitoringUnread &&
    (bucket === 'unread_completed' || (unread && status !== 'running' && status !== 'monitoring'));
  const isMonitoring =
    !isAttention &&
    !isRunning &&
    !isDualMonitoringUnread &&
    (status === 'monitoring' || bucket === 'monitoring');
  const isError = !isAttention && status === 'error';

  const label = isDualMonitoringUnread
    ? getStatusLabel('monitoring', true, locale, true)
    : getStatusLabel(status, unread, locale, monitoringReplyUnread);

  const indicator = isAttention ? (
    <span className="relative flex h-2 w-2 shrink-0 items-center justify-center">
      <span className="h-2 w-2 rounded-full bg-[var(--color-attention)] am-pulse-attention" />
    </span>
  ) : isDualMonitoringUnread ? (
    <span className="inline-flex shrink-0 items-center gap-1">
      <span className="h-2 w-2 shrink-0 rounded-full bg-[var(--color-completed)] shadow-[0_0_5px_var(--color-completed)]" />
      <Radar
        className="h-3 w-3 shrink-0 text-[var(--color-monitoring)] am-pulse-attention"
        strokeWidth={2}
      />
    </span>
  ) : isUnreadCompleted ? (
    <span className="h-2 w-2 shrink-0 rounded-full bg-[var(--color-completed)]" />
  ) : isRunning ? (
    <Loader2
      className="h-3 w-3 shrink-0 animate-spin text-[var(--color-running)]"
      strokeWidth={2}
    />
  ) : isMonitoring ? (
    <Radar
      className="h-3 w-3 shrink-0 text-[var(--color-monitoring)] am-pulse-attention"
      strokeWidth={2}
    />
  ) : isError ? (
    <span className="h-2 w-2 shrink-0 rounded-full bg-[var(--color-error)]" />
  ) : pinned ? (
    <Pin className="h-3 w-3 shrink-0 text-[var(--color-accent)]" strokeWidth={1.8} />
  ) : (
    <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--text-disabled)]" />
  );

  if (!showLabel) {
    return (
      <span
        className="inline-flex items-center justify-center"
        title={label}
        data-dual-status={isDualMonitoringUnread ? 'monitoring-completed' : undefined}
      >
        {indicator}
      </span>
    );
  }

  const pillTone = isAttention
    ? 'bg-[var(--bg-attention-tint)] text-[var(--color-attention)] border-[var(--border-attention)]'
    : isDualMonitoringUnread
      ? 'border-[var(--border-monitoring)] border-l-2 border-l-[var(--color-completed)] text-[var(--color-completed)]'
      : isUnreadCompleted
        ? 'bg-[var(--bg-completed-tint)] text-[var(--color-completed)] border-[var(--border-completed)]'
        : isRunning
          ? 'bg-[var(--bg-running-tint)] text-[var(--color-running)] border-[var(--border-running)]'
          : isMonitoring
            ? 'bg-[var(--bg-monitoring-tint)] text-[var(--color-monitoring)] border-[var(--border-monitoring)]'
            : isError
              ? 'bg-[var(--bg-error-tint)] text-[var(--color-error)] border-[var(--border-error)]'
              : 'bg-[var(--bg-surface-2)] text-[var(--text-secondary)] border-[var(--border-subtle)]';

  const dualLabelParts = isDualMonitoringUnread ? label.split(' · ') : null;

  return (
    <span
      data-dual-status={isDualMonitoringUnread ? 'monitoring-completed' : undefined}
      style={
        isDualMonitoringUnread
          ? {
              background:
                'linear-gradient(90deg, var(--bg-completed-tint) 0%, var(--bg-monitoring-tint) 100%)',
            }
          : undefined
      }
      className={clsx(
        'inline-flex items-center gap-1.5 whitespace-nowrap rounded border font-medium tabular-nums',
        compact ? 'px-1.5 py-0.5 text-[11px] leading-none' : 'px-2 py-0.5 text-[11px] leading-4',
        pillTone,
      )}
    >
      {indicator}
      {dualLabelParts && dualLabelParts.length === 2 ? (
        <span className="inline-flex items-center gap-1">
          <span className="text-[var(--color-completed)]">{dualLabelParts[0]}</span>
          <span className="text-[var(--text-muted)]">·</span>
          <span className="text-[var(--color-monitoring)]">{dualLabelParts[1]}</span>
        </span>
      ) : (
        <span>{label}</span>
      )}
    </span>
  );
}

export function AgentBadge({
  kind,
  isAgent,
  agyVariant,
}: {
  kind: AgentKind;
  isAgent: boolean;
  agyVariant?: string | null;
}) {
  const label = getAgentLabel(kind, agyVariant);
  const tone = getAgentBadgeTone(kind, isAgent);
  return (
    <span
      data-agent-tone={tone}
      className={clsx(
        'inline-flex shrink-0 items-center rounded px-1.5 py-0.5 font-mono-code text-[11px] leading-none tracking-tight',
        getAgentBadgeClassName(kind, isAgent),
      )}
    >
      {label}
    </span>
  );
}

export function GoalProgressChip({ progress }: { progress?: GoalProgress | null }) {
  const { locale } = useI18n();
  if (!progress) return null;
  if (!progress.active && progress.totalSteps === 0) return null;

  const modeLabel = getGoalModeLabel(progress.mode, locale);
  const ratio = progress.totalSteps > 0 ? `${progress.doneSteps}/${progress.totalSteps}` : null;

  return (
    <span
      className={clsx(
        'inline-flex shrink-0 items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] font-semibold leading-none tabular-nums',
        progress.active
          ? 'border-[var(--border-monitoring)] bg-[var(--bg-monitoring-tint)] text-[var(--color-monitoring)]'
          : 'border-[var(--border-completed)] bg-[var(--bg-completed-tint)] text-[var(--color-completed)]',
      )}
      title={localizeServerText(progress.phaseLabel, locale)}
    >
      {progress.mode === 'swarm' ? (
        <Users className="h-2.5 w-2.5" />
      ) : progress.mode === 'schedule' ? (
        <Clock className="h-2.5 w-2.5" />
      ) : (
        <Target className="h-2.5 w-2.5" />
      )}
      <span>{ratio ? `${modeLabel} ${ratio}` : modeLabel}</span>
    </span>
  );
}

export function GoalProgressCompact({
  progress,
  className,
}: {
  progress: GoalProgress;
  className?: string;
}) {
  const { locale, t } = useI18n();
  const modeLabel = getGoalModeLabel(progress.mode, locale);
  const hasSteps = progress.totalSteps > 0;
  const pct = progress.percent ?? 0;

  return (
    <div
      className={clsx(
        'rounded-md border px-2 py-1.5 text-[11px]',
        progress.active
          ? 'border-[var(--border-monitoring)] bg-[var(--bg-monitoring-tint)]/75'
          : 'border-[var(--border-subtle)] bg-[var(--bg-surface-2)]/70',
        className,
      )}
    >
      <div className="flex items-center justify-between gap-2 tabular-nums">
        <span className="flex min-w-0 items-center gap-1.5 font-medium text-[var(--text-primary)]">
          {progress.mode === 'swarm' ? (
            <Users className="h-3 w-3 shrink-0 text-[var(--color-monitoring)]" />
          ) : progress.mode === 'schedule' ? (
            <Clock className="h-3 w-3 shrink-0 text-[var(--color-monitoring)]" />
          ) : (
            <Target className="h-3 w-3 shrink-0 text-[var(--color-monitoring)]" />
          )}
          <span className="shrink-0 font-semibold text-[var(--color-monitoring)]">{modeLabel}</span>
          <span className="truncate text-[var(--text-secondary)]">
            {localizeServerText(progress.currentStep || progress.phaseLabel, locale)}
          </span>
        </span>
        <span className="shrink-0 font-mono-code text-[10.5px] font-semibold text-[var(--color-monitoring)]">
          {hasSteps
            ? `${progress.doneSteps}/${progress.totalSteps}`
            : progress.scheduleInfo?.intervalText
              ? localizeServerText(progress.scheduleInfo.intervalText, locale)
              : t('goal.ongoing')}
        </span>
      </div>

      {hasSteps && (
        <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-inset)]">
          <div
            className={clsx(
              'h-full rounded-full transition-all duration-300',
              progress.active ? 'bg-[var(--color-monitoring)]' : 'bg-[var(--color-completed)]',
            )}
            style={{ width: `${Math.max(progress.active ? 6 : 0, Math.min(100, pct))}%` }}
          />
        </div>
      )}
    </div>
  );
}

export function GoalChecklistView({
  progress,
  maxItems,
}: {
  progress: GoalProgress;
  maxItems?: number;
}) {
  const { locale, t } = useI18n();
  const steps = progress.steps;
  let displaySteps: GoalStepItem[] = steps;
  let hiddenCount = 0;

  if (maxItems && steps.length > maxItems) {
    // Keep window focused around the first in_progress / pending step
    const activeIdx = steps.findIndex((s) => s.status === 'in_progress' || s.status === 'pending');
    const start = activeIdx > 1 ? Math.min(activeIdx - 1, steps.length - maxItems) : 0;
    displaySteps = steps.slice(start, start + maxItems);
    hiddenCount = steps.length - displaySteps.length;
  }

  return (
    <div className="space-y-2">
      {/* Meta badges & progress bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px] tabular-nums">
        <div className="flex flex-wrap items-center gap-2">
          <GoalProgressChip progress={progress} />
          {progress.scheduleInfo && (
            <span className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)]">
              <Clock className="h-3 w-3 text-[var(--color-monitoring)]" />
              <span>{localizeServerText(progress.scheduleInfo.intervalText, locale)}</span>
            </span>
          )}
          {progress.swarmInfo && progress.swarmInfo.activeWorkers > 0 && (
            <span className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)]">
              <Users className="h-3 w-3 text-[var(--color-monitoring)]" />
              <span>
                {t('goal.swarmWorkers', {
                  active: progress.swarmInfo.activeWorkers,
                  total: progress.swarmInfo.totalWorkers,
                })}
              </span>
            </span>
          )}
        </div>

        {progress.totalSteps > 0 && (
          <span className="font-mono-code text-[11px] font-semibold text-[var(--text-primary)]">
            {t('goal.stepsProgress', {
              done: progress.doneSteps,
              total: progress.totalSteps,
              percent: progress.percent ?? 0,
            })}
          </span>
        )}
      </div>

      {progress.totalSteps > 0 && (
        <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-inset)]">
          <div
            className={clsx(
              'h-full rounded-full transition-all duration-300',
              progress.active ? 'bg-[var(--color-monitoring)]' : 'bg-[var(--color-completed)]',
            )}
            style={{ width: `${Math.max(progress.active ? 5 : 0, Math.min(100, progress.percent ?? 0))}%` }}
          />
        </div>
      )}

      {displaySteps.length > 0 && (
        <ul className="space-y-1">
          {displaySteps.map((step, idx) => (
            <li
              key={`${idx}-${step.title}`}
              className="flex items-start gap-2 text-[12px] leading-snug"
            >
              {step.status === 'done' || step.status === 'skipped' ? (
                <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--color-completed)]" />
              ) : step.status === 'in_progress' ? (
                <Loader2 className="mt-0.5 h-3.5 w-3.5 shrink-0 animate-spin text-[var(--color-monitoring)]" />
              ) : step.status === 'failed' ? (
                <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--color-error)]" />
              ) : (
                <Circle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--text-disabled)]" />
              )}
              <span
                className={clsx(
                  'min-w-0 flex-1',
                  step.status === 'done' || step.status === 'skipped'
                    ? 'text-[var(--text-muted)] line-through decoration-[var(--border-strong)]'
                    : step.status === 'in_progress'
                      ? 'font-medium text-[var(--text-primary)]'
                      : step.status === 'failed'
                        ? 'text-[var(--color-error)]'
                        : 'text-[var(--text-secondary)]',
                )}
              >
                {step.title}
              </span>
            </li>
          ))}
          {hiddenCount > 0 && (
            <li className="pl-5 text-[11px] text-[var(--text-muted)]">
              {t('goal.remainingSteps', { count: hiddenCount })}
            </li>
          )}
        </ul>
      )}
    </div>
  );
}
