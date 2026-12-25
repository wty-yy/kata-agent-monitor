import {
  isAgyAgentKind,
  isAntigravityAppPaneId,
  isKittyPaneId,
  isStandalonePaneId,
  isTmuxPaneIdOrScoped,
  isValidAgyVariantName,
  isVirtualSessionId,
  isVirtualSessionName,
  parsePaneKey,
  parseScopedTmuxPaneId,
  type AgentKind,
  type GoalWorkMode,
  type PaneActivityStatus,
  type PaneInfo,
} from '@agent-monitor/shared';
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

export function getAgentLabel(kind: AgentKind, agyVariant?: string | null): string {
  if (isAgyAgentKind(kind)) {
    const cleaned = agyVariant?.trim();
    if (cleaned && isValidAgyVariantName(cleaned)) {
      return cleaned;
    }
    return kind;
  }
  switch (kind) {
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
    default:
      return String(kind);
  }
}

export function getPaneAgentLabel(
  pane: Pick<PaneInfo, 'agentKind' | 'agyVariant'>,
): string {
  return getAgentLabel(pane.agentKind, pane.agyVariant);
}

export function getAssistantDisplayName(
  kind: AgentKind,
  agyVariant?: string | null,
): string {
  if (isAgyAgentKind(kind)) {
    const label = getAgentLabel(kind, agyVariant);
    return label === 'agy' ? 'Antigravity' : `Antigravity (${label})`;
  }
  switch (kind) {
    case 'claude':
      return 'Claude Code';
    case 'codex':
      return 'Codex';
    case 'opencode':
      return 'OpenCode';
    case 'aider':
      return 'Aider';
    default:
      return 'Agent';
  }
}

export type AgentBadgeTone = 'agy' | 'agent' | 'shell';

export function getAgentBadgeTone(kind: AgentKind, isAgent = true): AgentBadgeTone {
  if (isAgyAgentKind(kind)) return 'agy';
  if (isAgent && kind !== 'shell') return 'agent';
  return 'shell';
}

export function getAgentBadgeClassName(kind: AgentKind, isAgent = true): string {
  const tone = getAgentBadgeTone(kind, isAgent);
  return tone === 'shell'
    ? 'text-[var(--text-muted)]'
    : 'border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] text-[var(--text-secondary)]';
}

/**
 * Mirrors backend eligibility rules in `apps/server/src/engine/monitor.ts` (`switchPaneAgy`)
 * and `apps/server/src/drivers/agy-switch.ts`.
 * True ONLY for live real tmux panes running an Antigravity CLI (`agy*`) variant.
 */
export function isSwitchableAgyPane(
  pane: Pick<
    PaneInfo,
    'key' | 'hostId' | 'paneId' | 'sessionId' | 'sessionName' | 'sourceKind' | 'agentKind' | 'dead'
  > | null | undefined,
): boolean {
  if (!pane) return false;
  if (pane.dead) return false;
  if (pane.sourceKind !== undefined && pane.sourceKind !== 'tmux') return false;
  if (isVirtualSessionId(pane.sessionId) || isVirtualSessionName(pane.sessionName)) {
    return false;
  }
  if (!isAgyAgentKind(pane.agentKind)) return false;

  const parsed = parsePaneKey(pane.key);
  const hostId = parsed?.hostId ?? pane.hostId;
  const paneId = parsed?.paneId ?? pane.paneId;
  if (!paneId) return false;

  if (
    isAntigravityAppPaneId(paneId) ||
    isStandalonePaneId(paneId) ||
    isKittyPaneId(paneId) ||
    /^(?:feishu|agyapp|kitty|standalone):/i.test(paneId) ||
    !isTmuxPaneIdOrScoped(paneId) ||
    (hostId !== 'local' && parseScopedTmuxPaneId(paneId) !== null)
  ) {
    return false;
  }

  return true;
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
    pane.agyVariant,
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
