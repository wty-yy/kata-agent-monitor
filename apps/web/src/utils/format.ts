import type { AgentKind, GoalWorkMode, PaneActivityStatus, PaneInfo } from '@agent-monitor/shared';
import { getCurrentLocale, localizeServerText, localizeWindowName, translate, type Locale } from '../i18n';

export function formatRelativeTime(
  timestamp: number | null | undefined,
  now = Date.now(),
  locale: Locale = getCurrentLocale(),
): string {
  if (!timestamp) return '—';
  const diffSec = Math.max(0, Math.floor((now - timestamp) / 1000));
  if (diffSec < 5) return translate(locale, 'time.justNow');
  if (diffSec < 60) return translate(locale, 'time.secondsAgo', { n: diffSec });
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return translate(locale, 'time.minutesAgo', { n: diffMin });
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return translate(locale, 'time.hoursAgo', { n: diffHour });
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 30) return translate(locale, 'time.daysAgo', { n: diffDay });
  const d = new Date(timestamp);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

export function getPaneDisplayTitle(pane: PaneInfo, locale: Locale = getCurrentLocale()): string {
  if (pane.customAlias && pane.customAlias.trim()) return pane.customAlias.trim();
  if (pane.conversationTitle && pane.conversationTitle.trim()) {
    return localizeServerText(pane.conversationTitle.trim(), locale);
  }
  const title = pane.paneTitle?.trim();
  if (title && title !== pane.currentCommand && !/^[a-zA-Z0-9._-]+@[a-zA-Z0-9._-]+:/.test(title)) {
    return localizeServerText(title, locale);
  }
  if (pane.windowName && pane.windowName !== pane.currentCommand) {
    return `${localizeWindowName(pane.windowName, locale)} · ${pane.target}`;
  }
  return `${pane.sessionName}:${pane.windowIndex}.${pane.paneIndex}`;
}

export function getAgentLabel(kind: AgentKind): string {
  switch (kind) {
    case 'agy':
      return 'agy';
    case 'agy2':
      return 'agy2';
    case 'claude':
      return 'claude';
    case 'codex':
      return 'codex';
    case 'opencode':
      return 'opencode';
    case 'aider':
      return 'aider';
    case 'generic_agent':
      return 'agent';
    case 'shell':
      return 'shell';
  }
}

export function getStatusLabel(
  status: PaneActivityStatus,
  unread?: boolean,
  locale: Locale = getCurrentLocale(),
  monitoringReplyUnread?: boolean,
): string {
  switch (status) {
    case 'needs_attention':
      return translate(locale, 'status.needs_attention');
    case 'completed':
      return translate(locale, unread ? 'status.completedUnread' : 'status.completed');
    case 'running':
      return translate(locale, 'status.running');
    case 'monitoring':
      if (unread && monitoringReplyUnread) {
        return translate(locale, 'status.monitoringUnread');
      }
      return translate(locale, 'status.monitoring');
    case 'error':
      return translate(locale, 'status.error');
    case 'idle':
      return translate(locale, unread ? 'status.idleUnread' : 'status.idle');
  }
}

export function getGoalModeLabel(mode: GoalWorkMode, locale: Locale = getCurrentLocale()): string {
  switch (mode) {
    case 'goal':
      return translate(locale, 'goal.mode.goal');
    case 'schedule':
      return translate(locale, 'goal.mode.schedule');
    case 'swarm':
      return translate(locale, 'goal.mode.swarm');
    case 'background':
      return translate(locale, 'goal.mode.background');
  }
}

export function shortenPath(fullPath: string): string {
  if (!fullPath) return '';
  const homeMatch = fullPath.match(/^\/(?:home|Users)\/[^/]+(.*)$/);
  if (homeMatch) {
    return `~${homeMatch[1] || ''}`;
  }
  return fullPath;
}

export function matchesPaneSearch(pane: PaneInfo, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const fields = [
    pane.customAlias,
    pane.conversationTitle,
    pane.paneTitle,
    pane.sessionName,
    pane.windowName,
    pane.target,
    pane.hostName,
    pane.currentPath,
    pane.currentCommand,
    pane.agentKind,
    pane.statusReason,
    pane.latestPrompt,
    pane.currentProgress,
    pane.latestReply?.preview,
    pane.latestReply?.promptHint,
    pane.goalProgress?.mode,
    pane.goalProgress?.goalTitle,
    pane.goalProgress?.phaseLabel,
    pane.goalProgress?.currentStep,
  ];
  return fields.some((f) => f && f.toLowerCase().includes(q));
}
