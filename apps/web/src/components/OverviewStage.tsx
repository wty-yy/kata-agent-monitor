import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import clsx from 'clsx';
import { AnimatePresence, motion } from 'framer-motion';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  AppWindow,
  Archive,
  ArchiveRestore,
  ArrowRight,
  ArrowUp,
  CheckCheck,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Compass,
  Folder,
  History,
  Layers,
  MessageSquare,
  Pin,
  Plus,
  Radar,
  Server,
  Sparkles,
  Terminal,
} from 'lucide-react';
import {
  ANTIGRAVITY_APP_SESSION_ID,
  KITTY_SESSION_ID,
  STANDALONE_SESSION_ID,
  type AttentionItem,
  type HostInfo,
  type PaneInfo,
} from '@agent-monitor/shared';
import {
  formatRelativeTime,
  getAgentLabel,
  getPaneAgentLabel,
  getPaneDisplayTitle,
  shortenPath,
} from '../utils/format';
import { useI18n } from '../hooks/useI18n';
import {
  localizeHostName,
  localizeServerText,
  localizeWindowName,
  translate,
  type Locale,
} from '../i18n';
import {
  AgentBadge,
  GoalChecklistView,
  GoalProgressCompact,
  StatusLamp,
} from './StatusPrimitives';

type OverviewSectionKey = 'attention' | 'unread' | 'active' | 'recent' | 'sessions';
export type OverviewJumpSection = 'attention' | 'unread' | 'active' | 'sessions';
type OverviewCardVariant = 'attention' | 'unread' | 'running' | 'monitoring' | 'default';
type CardContextMode = 'attention' | 'reply' | 'progress' | 'idle_fallback';

interface SessionGroup {
  groupKey: string;
  slug: string;
  hostId: string;
  hostName: string;
  sessionId: string;
  sessionName: string;
  panes: PaneInfo[];
  archivedPanes: PaneInfo[];
  attentionCount: number;
  unreadCount: number;
  runningCount: number;
  monitoringCount: number;
}

interface OverviewStageProps {
  scopeLabel: string;
  hosts: HostInfo[];
  panes: PaneInfo[];
  archivedPanes?: PaneInfo[];
  attentionQueue: AttentionItem[];
  onlyAgents: boolean;
  onToggleOnlyAgents: (only: boolean) => void;
  onSelectPane: (paneKey: string) => void;
  onSetPaneArchived?: (paneKey: string, archived: boolean) => void;
  onJumpNextUnread: () => void;
  onMarkAllRead: () => void;
  onOpenHostManager: () => void;
  jumpRequest?: { section: OverviewJumpSection; nonce: number } | null;
}

const OVERVIEW_COLLAPSED_STORAGE_KEY = 'am-overview-collapsed-sessions-v1';
const OVERVIEW_RECENT_COLLAPSED_STORAGE_KEY = 'am-overview-recent-collapsed-v1';
const OVERVIEW_TOC_WIDTH_STORAGE_KEY = 'am-overview-toc-width-v1';
const OVERVIEW_TOC_COLLAPSED_STORAGE_KEY = 'am-overview-toc-collapsed-v1';
const RECENT_DEFAULT_LIMIT = 6;
const TOC_DEFAULT_WIDTH = 224;
const TOC_MIN_WIDTH = 176;
const TOC_MAX_WIDTH = 340;

let lastConsumedJumpNonce = -1;

const SECTION_FLASH_STYLES: Record<OverviewSectionKey, CSSProperties> = {
  attention: {
    ['--section-flash-color' as string]: 'var(--color-attention)',
    ['--section-flash-bg' as string]: 'var(--bg-attention-tint)',
  },
  unread: {
    ['--section-flash-color' as string]: 'var(--color-completed)',
    ['--section-flash-bg' as string]: 'var(--bg-completed-tint)',
  },
  active: {
    ['--section-flash-color' as string]: 'var(--color-running)',
    ['--section-flash-bg' as string]: 'var(--bg-running-tint)',
  },
  recent: {
    ['--section-flash-color' as string]: 'var(--color-completed)',
    ['--section-flash-bg' as string]: 'var(--bg-completed-tint)',
  },
  sessions: {
    ['--section-flash-color' as string]: 'var(--color-accent)',
    ['--section-flash-bg' as string]: 'var(--bg-accent-tint)',
  },
};

const COMPACT_MARKDOWN_COMPONENTS: Components = {
  p: ({ children }) => <span className="mr-1.5">{children}</span>,
  h1: ({ children }) => (
    <strong className="mr-1.5 font-semibold text-[var(--text-primary)]">{children}</strong>
  ),
  h2: ({ children }) => (
    <strong className="mr-1.5 font-semibold text-[var(--text-primary)]">{children}</strong>
  ),
  h3: ({ children }) => (
    <strong className="mr-1.5 font-semibold text-[var(--text-primary)]">{children}</strong>
  ),
  h4: ({ children }) => (
    <strong className="mr-1.5 font-semibold text-[var(--text-primary)]">{children}</strong>
  ),
  ul: ({ children }) => <span className="mr-1">{children}</span>,
  ol: ({ children }) => <span className="mr-1">{children}</span>,
  li: ({ children }) => <span className="mr-1.5">• {children}</span>,
  code: ({ children }) => (
    <code className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] px-1 py-0 font-mono-code text-[11px] text-[var(--text-primary)]">
      {children}
    </code>
  ),
  pre: ({ children }) => <span className="font-mono-code text-[11px]">{children}</span>,
  blockquote: ({ children }) => <span className="italic opacity-90">{children}</span>,
  a: ({ children }) => <span className="text-[var(--color-cyan)]">{children}</span>,
  hr: () => <span className="mx-1 text-[var(--text-muted)]">·</span>,
  table: ({ children }) => <span>{children}</span>,
  thead: ({ children }) => <span>{children}</span>,
  tbody: ({ children }) => <span>{children}</span>,
  tr: ({ children }) => <span className="mr-1.5">{children}</span>,
  th: ({ children }) => <strong className="mr-1 font-semibold">{children}</strong>,
  td: ({ children }) => <span className="mr-1">{children}</span>,
};

function getCompletedTimestamp(p: PaneInfo): number {
  return p.lastCompletedAt ?? p.latestReply?.capturedAt ?? p.lastActivityAt;
}

function isActivePane(p: PaneInfo): boolean {
  return p.status === 'running' || p.status === 'monitoring' || Boolean(p.goalProgress?.active);
}

function isDualMonitoringUnreadPane(p: PaneInfo): boolean {
  return (
    p.status !== 'running' &&
    p.status !== 'needs_attention' &&
    Boolean(p.unread) &&
    Boolean(p.monitoringReplyUnread) &&
    (p.status === 'monitoring' || Boolean(p.goalProgress?.active))
  );
}

function resolveCardContext(
  pane: PaneInfo,
  isAttention: boolean,
  locale: Locale,
): {
  prompt: string | null;
  mode: CardContextMode;
  text: string;
  isMarkdown: boolean;
} {
  const prompt = pane.latestPrompt?.trim() || null;
  const replyPreview = pane.latestReply?.preview?.trim() || null;
  const hasReplyForLatest = pane.hasReplyForLatestPrompt !== false;
  const liveProgress =
    localizeServerText(
      pane.currentProgress?.trim() ||
        pane.goalProgress?.currentStep?.trim() ||
        pane.goalProgress?.phaseLabel?.trim() ||
        pane.statusReason?.trim(),
      locale,
    ) || null;

  if (isAttention) {
    const attentionText =
      localizeServerText(
        pane.latestReply?.promptHint?.trim() ||
          pane.currentProgress?.trim() ||
          pane.statusReason?.trim() ||
          (hasReplyForLatest ? replyPreview : null),
        locale,
      ) || translate(locale, 'overview.attentionFallback');
    return {
      prompt,
      mode: 'attention',
      text: attentionText,
      isMarkdown: false,
    };
  }

  if (hasReplyForLatest && replyPreview) {
    return {
      prompt,
      mode: 'reply',
      text: localizeServerText(replyPreview, locale),
      isMarkdown: pane.latestReply?.format === 'markdown',
    };
  }

  if (pane.hasReplyForLatestPrompt === false || liveProgress || isActivePane(pane)) {
    return {
      prompt,
      mode: 'progress',
      text: liveProgress || translate(locale, 'queue.thinkingFallback'),
      isMarkdown: false,
    };
  }

  return {
    prompt,
    mode: 'idle_fallback',
    text: translate(locale, 'overview.currentCommand', { cmd: pane.currentCommand || 'shell' }),
    isMarkdown: false,
  };
}

function getPaneCardVariant(pane: PaneInfo): OverviewCardVariant {
  if (pane.status === 'needs_attention') return 'attention';
  if (pane.status === 'running') return 'running';
  if (pane.status === 'monitoring' || Boolean(pane.goalProgress?.active)) return 'monitoring';
  if (pane.unread) return 'unread';
  return 'default';
}

function compareNatural(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
}

function toSafeSlug(input: string): string {
  const cleaned = input
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, (segment) => {
      const hex = Array.from(segment)
        .map((ch) => ch.codePointAt(0)?.toString(16) ?? '')
        .join('');
      return `-${hex || 'x'}-`;
    })
    .replace(/^-+|-+$/g, '');
  return cleaned || 'session';
}

function getInformativeWindowName(pane: PaneInfo, displayTitle: string): string | null {
  if (pane.sourceKind === 'standalone') return null;
  const wn = pane.windowName?.trim();
  if (!wn) return null;
  const lower = wn.toLowerCase();
  if (
    lower === pane.currentCommand?.trim().toLowerCase() ||
    lower === pane.sessionName?.trim().toLowerCase() ||
    lower === getAgentLabel(pane.agentKind).toLowerCase() ||
    lower === getPaneAgentLabel(pane).toLowerCase() ||
    lower === 'bash' ||
    lower === 'zsh' ||
    lower === 'sh' ||
    lower === 'fish' ||
    lower === 'node' ||
    displayTitle.includes(wn)
  ) {
    return null;
  }
  return wn;
}

function readCollapsedSessions(): Record<string, boolean> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(OVERVIEW_COLLAPSED_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const next: Record<string, boolean> = {};
    for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof val === 'boolean') next[key] = val;
    }
    return next;
  } catch {
    return {};
  }
}

function readRecentCollapsed(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(OVERVIEW_RECENT_COLLAPSED_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

function clampTocWidth(width: number): number {
  if (!Number.isFinite(width)) return TOC_DEFAULT_WIDTH;
  return Math.max(TOC_MIN_WIDTH, Math.min(TOC_MAX_WIDTH, Math.round(width)));
}

function readTocWidth(): number {
  if (typeof window === 'undefined') return TOC_DEFAULT_WIDTH;
  try {
    const raw = window.localStorage.getItem(OVERVIEW_TOC_WIDTH_STORAGE_KEY);
    if (!raw) return TOC_DEFAULT_WIDTH;
    const num = Number(raw);
    return Number.isFinite(num) ? clampTocWidth(num) : TOC_DEFAULT_WIDTH;
  } catch {
    return TOC_DEFAULT_WIDTH;
  }
}

function readTocCollapsed(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(OVERVIEW_TOC_COLLAPSED_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

function PaneCardContextBody({
  pane,
  isAttention = false,
  compact = false,
}: {
  pane: PaneInfo;
  isAttention?: boolean;
  compact?: boolean;
}) {
  const { locale, t } = useI18n();
  const ctx = resolveCardContext(pane, isAttention, locale);
  const isMonitoringTone =
    ctx.mode === 'progress' &&
    pane.status !== 'running' &&
    (pane.status === 'monitoring' || Boolean(pane.goalProgress?.active));

  return (
    <div className={clsx('min-w-0', compact ? 'space-y-1.5' : 'space-y-2')}>
      {ctx.prompt && (
        <div
          className="flex min-w-0 items-center gap-1.5"
          data-card-prompt="true"
          title={ctx.prompt}
        >
          <span className="inline-flex h-[17px] shrink-0 items-center rounded border border-[var(--border-accent)]/55 bg-[var(--bg-accent-tint)] px-1.5 text-[10px] font-semibold leading-none text-[var(--color-accent)]">
            {t('queue.promptBadge')}
          </span>
          <span className="min-w-0 flex-1 truncate text-[12px] font-medium leading-snug text-[var(--text-primary)]">
            {ctx.prompt}
          </span>
        </div>
      )}

      {ctx.mode === 'progress' ? (
        <div className="flex min-w-0 items-start gap-1.5" data-card-progress="true">
          <span
            className={clsx(
              'mt-[2px] inline-flex h-[17px] shrink-0 items-center rounded border px-1.5 text-[10px] font-semibold leading-none',
              isMonitoringTone
                ? 'border-[var(--border-monitoring)]/65 bg-[var(--bg-monitoring-tint)] text-[var(--color-monitoring)]'
                : 'border-[var(--border-running)]/65 bg-[var(--bg-running-tint)] text-[var(--color-running)]',
            )}
          >
            {t('queue.progressBadge')}
          </span>
          <p
            className={clsx(
              'm-0 min-w-0 flex-1 line-clamp-2 break-words text-[12px] leading-[1.45] text-[var(--text-secondary)]',
              !compact && 'min-h-[2.9em]',
            )}
          >
            {ctx.text}
          </p>
        </div>
      ) : ctx.mode === 'reply' && ctx.isMarkdown ? (
        <div
          data-card-reply="true"
          className={clsx(
            'line-clamp-2 overflow-hidden break-words text-[12px] leading-[1.45] text-[var(--text-secondary)]',
            !compact && 'min-h-[2.9em]',
          )}
        >
          <ReactMarkdown remarkPlugins={[remarkGfm]} components={COMPACT_MARKDOWN_COMPONENTS}>
            {ctx.text}
          </ReactMarkdown>
        </div>
      ) : (
        <p
          data-card-reply={ctx.mode === 'reply' ? 'true' : undefined}
          className={clsx(
            'm-0 line-clamp-2 break-words text-[12px] leading-[1.45]',
            !compact && 'min-h-[2.9em]',
            ctx.mode === 'attention'
              ? 'text-[var(--color-attention)]'
              : ctx.mode === 'reply'
                ? 'text-[var(--text-secondary)]'
                : 'italic text-[var(--text-muted)]',
          )}
        >
          {ctx.text}
        </p>
      )}
    </div>
  );
}

function OverviewSourceTag({ pane }: { pane: PaneInfo }) {
  const { t } = useI18n();
  if (pane.sourceKind === 'kitty') {
    return (
      <span
        data-source-tag="kitty"
        className="inline-flex shrink-0 items-center gap-0.5 rounded border border-[var(--border-running)]/45 bg-[var(--bg-running-tint)]/80 px-1.5 py-[1px] text-[10px] font-semibold leading-none text-[var(--color-cyan)]"
      >
        <Terminal className="h-2.5 w-2.5 shrink-0" />
        <span>{t('common.kittyTag')}</span>
      </span>
    );
  }
  if (pane.sourceKind === 'standalone') {
    const label = pane.standaloneMeta?.terminalLabel || t('common.standaloneTag');
    return (
      <span
        data-source-tag="standalone"
        className="inline-flex max-w-[128px] shrink-0 items-center gap-0.5 truncate rounded border border-[var(--border-hover)]/75 bg-[var(--bg-surface-2)] px-1.5 py-[1px] text-[10px] font-medium leading-none text-[var(--text-secondary)]"
        title={label}
      >
        <AppWindow className="h-2.5 w-2.5 shrink-0 opacity-80" />
        <span className="truncate">{label}</span>
      </span>
    );
  }
  if (pane.sourceKind === 'feishu') {
    return (
      <span
        data-source-tag="feishu"
        className="inline-flex shrink-0 items-center gap-0.5 rounded border border-[var(--border-accent)]/35 bg-[var(--bg-accent-tint)] px-1.5 py-[1px] text-[10px] font-semibold leading-none text-[var(--color-accent)]"
      >
        <MessageSquare className="h-2.5 w-2.5 shrink-0" />
        <span>{t('common.feishuTag')}</span>
      </span>
    );
  }
  if (pane.sourceKind === 'antigravity_app') {
    return (
      <span
        data-source-tag="antigravity_app"
        className="inline-flex shrink-0 items-center gap-0.5 rounded border border-[var(--border-monitoring)]/45 bg-[var(--bg-monitoring-tint)]/80 px-1.5 py-[1px] text-[10px] font-semibold leading-none text-[var(--color-monitoring)]"
        title={
          pane.antigravityAppMeta?.isOpenInApp ? t('agyApp.openInApp') : t('common.antigravityApp')
        }
      >
        <Sparkles className="h-2.5 w-2.5 shrink-0" />
        <span>{t('common.antigravityTag')}</span>
        {pane.antigravityAppMeta?.isOpenInApp && (
          <span
            data-app-open-dot="true"
            className="ml-0.5 h-1.5 w-1.5 rounded-full bg-[var(--color-completed)]"
          />
        )}
      </span>
    );
  }
  return null;
}

function RecentCompletedCard({
  pane,
  now,
  multiHost,
  onSelect,
}: {
  pane: PaneInfo;
  now: number;
  multiHost: boolean;
  onSelect: (paneKey: string) => void;
}) {
  const { locale } = useI18n();
  const title = getPaneDisplayTitle(pane, locale);
  const completedAt = getCompletedTimestamp(pane);

  return (
    <div
      role="button"
      tabIndex={0}
      data-recent-card={pane.key}
      data-completed-at={completedAt}
      onClick={() => onSelect(pane.key)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onSelect(pane.key);
        }
      }}
      className="am-card group flex min-w-0 cursor-pointer flex-col justify-between overflow-hidden text-left active:scale-[0.995]"
    >
      <div className="min-w-0">
        {/* Compact Card Header */}
        <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-header-strip)]/80 px-3.5 py-2">
          <div className="flex min-w-0 items-center gap-1.5">
            <CheckCircle2
              className="h-3.5 w-3.5 shrink-0 text-[var(--color-completed)]/80"
              strokeWidth={2}
            />
            <span
              className="truncate text-[12.5px] font-semibold text-[var(--text-primary)] group-hover:text-[var(--color-accent)]"
              title={title}
            >
              {title}
            </span>
            {pane.pinned && <Pin className="h-3 w-3 shrink-0 text-[var(--color-accent)]" />}
          </div>
          <span
            className="shrink-0 text-[11px] font-medium whitespace-nowrap text-[var(--text-muted)] tabular-nums"
            title={new Date(completedAt).toLocaleString()}
          >
            {formatRelativeTime(completedAt, now, locale)}
          </span>
        </div>

        {/* Compact Card Body: 1-line Prompt + 2-line Reply/Progress */}
        <div className="min-w-0 px-3.5 py-2">
          <PaneCardContextBody pane={pane} compact />
        </div>
      </div>

      {/* Compact Card Footer */}
      <div className="flex min-w-0 items-center justify-between gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-inset)]/40 px-3.5 py-1.5 text-[11px] text-[var(--text-muted)] tabular-nums">
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <AgentBadge kind={pane.agentKind} isAgent={pane.isAgent} agyVariant={pane.agyVariant} />
          <OverviewSourceTag pane={pane} />
          <span className="truncate font-mono-code font-medium text-[var(--text-secondary)]">
            {pane.target}
          </span>
          {multiHost && (
            <span className="truncate rounded bg-[var(--bg-surface-2)] px-1.5 py-0.5 text-[10px]">
              {localizeHostName(pane.hostName, pane.hostId === 'local', locale)}
            </span>
          )}
        </div>
        {pane.currentPath && (
          <span
            className="flex min-w-0 max-w-[44%] shrink items-center gap-1 truncate font-mono-code"
            title={pane.currentPath}
          >
            <Folder className="h-3 w-3 shrink-0 opacity-70" />
            <span className="truncate">{shortenPath(pane.currentPath)}</span>
          </span>
        )}
      </div>
    </div>
  );
}

function OverviewPaneCard({
  pane,
  now,
  multiHost,
  variant = 'default',
  showWindowName = false,
  mutedArchived = false,
  onSelect,
  onRestoreArchived,
}: {
  pane: PaneInfo;
  now: number;
  multiHost: boolean;
  variant?: OverviewCardVariant;
  showWindowName?: boolean;
  mutedArchived?: boolean;
  onSelect: (paneKey: string) => void;
  onRestoreArchived?: (paneKey: string) => void;
}) {
  const { locale, t } = useI18n();
  const title = getPaneDisplayTitle(pane, locale);
  const activePane = isActivePane(pane);
  const dualMonitoringUnread = !mutedArchived && isDualMonitoringUnreadPane(pane);
  const effectiveUnread = mutedArchived
    ? false
    : dualMonitoringUnread
      ? true
      : activePane
        ? false
        : pane.unread;
  const isAttentionVariant = variant === 'attention';
  const isRunningVariant = variant === 'running';
  const isMonitoringVariant = variant === 'monitoring';
  const isUnreadVariant = variant === 'unread';

  const ts =
    isUnreadVariant || dualMonitoringUnread
      ? getCompletedTimestamp(pane)
      : isRunningVariant || isMonitoringVariant || isAttentionVariant || activePane
        ? pane.lastPromptAt ?? pane.lastActivityAt
        : getCompletedTimestamp(pane);

  const rawWindowName = showWindowName ? getInformativeWindowName(pane, title) : null;
  const windowName = rawWindowName ? localizeWindowName(rawWindowName, locale) : null;
  const lampBucket = dualMonitoringUnread
    ? 'monitoring'
    : isMonitoringVariant && pane.status !== 'monitoring'
      ? 'monitoring'
      : undefined;

  return (
    <div
      role="button"
      tabIndex={0}
      data-archived-card={mutedArchived ? pane.key : undefined}
      data-dual-status={dualMonitoringUnread ? 'monitoring-completed' : undefined}
      onClick={() => onSelect(pane.key)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onSelect(pane.key);
        }
      }}
      className={clsx(
        'am-card group flex min-w-0 cursor-pointer flex-col justify-between overflow-hidden text-left active:scale-[0.995]',
        mutedArchived && 'opacity-80 hover:opacity-100',
        isAttentionVariant && 'border-[var(--border-attention)]',
        dualMonitoringUnread && 'border-[var(--border-monitoring)] border-l-2 border-l-[var(--color-completed)]',
        !dualMonitoringUnread && isUnreadVariant && 'border-[var(--border-completed)]',
        isRunningVariant && 'border-[var(--border-running)]/75',
        !dualMonitoringUnread && isMonitoringVariant && 'border-[var(--border-monitoring)]/80',
      )}
    >
      <div className="min-w-0">
        {/* Distinct Card Header Strip */}
        <div
          style={
            dualMonitoringUnread
              ? {
                  background:
                    'linear-gradient(90deg, var(--bg-completed-tint) 0%, var(--bg-monitoring-tint) 100%)',
                }
              : undefined
          }
          className={clsx(
            'relative flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-4 py-2.5',
            dualMonitoringUnread
              ? ''
              : isAttentionVariant
                ? 'bg-[var(--bg-attention-tint)]/55'
                : isUnreadVariant
                  ? 'bg-[var(--bg-completed-tint)]/45'
                  : isRunningVariant
                    ? 'bg-[var(--bg-running-tint)]/40'
                    : isMonitoringVariant
                      ? 'bg-[var(--bg-monitoring-tint)]/50'
                      : 'bg-[var(--bg-header-strip)]',
          )}
        >
          <div className="flex min-w-0 items-center gap-2">
            {mutedArchived ? (
              <Archive className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
            ) : (
              <StatusLamp
                status={pane.status}
                unread={effectiveUnread}
                monitoringReplyUnread={dualMonitoringUnread ? true : pane.monitoringReplyUnread}
                pinned={pane.pinned}
                bucket={lampBucket}
              />
            )}
            <span
              className={clsx(
                'truncate text-[13px] font-semibold',
                mutedArchived ? 'text-[var(--text-secondary)]' : 'text-[var(--text-primary)]',
              )}
              title={title}
            >
              {title}
            </span>
            {!mutedArchived && pane.pinned && (
              <Pin className="h-3 w-3 shrink-0 text-[var(--color-accent)]" />
            )}
          </div>
          <div className="flex shrink-0 items-center gap-2 tabular-nums">
            {mutedArchived ? (
              <>
                <span className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] px-1.5 py-0.5 text-[10px] font-medium leading-none text-[var(--text-muted)]">
                  {t('archive.badge')}
                </span>
                {onRestoreArchived && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onRestoreArchived(pane.key);
                    }}
                    className="inline-flex h-5 items-center gap-1 rounded border border-[var(--border-accent)]/50 bg-[var(--bg-accent-tint)] px-1.5 text-[10px] font-medium text-[var(--color-accent)] transition-colors hover:bg-[var(--color-accent)] hover:text-[var(--color-accent-fg)]"
                    title={t('archive.restoreAction')}
                  >
                    <ArchiveRestore className="h-2.5 w-2.5" />
                    <span>{t('archive.restoreShort')}</span>
                  </button>
                )}
              </>
            ) : (
              <StatusLamp
                status={pane.status}
                unread={effectiveUnread}
                monitoringReplyUnread={dualMonitoringUnread ? true : pane.monitoringReplyUnread}
                bucket={lampBucket}
                showLabel
                compact
              />
            )}
            <span className="text-[11px] whitespace-nowrap text-[var(--text-muted)]">
              {formatRelativeTime(ts, now, locale)}
            </span>
          </div>
          {isRunningVariant && (
            <div
              className="pointer-events-none absolute inset-x-0 bottom-0 h-[2px] overflow-hidden"
              aria-hidden="true"
            >
              <div className="am-running-shimmer h-full w-2/5 bg-[var(--color-running)] opacity-75" />
            </div>
          )}
        </div>

        {/* Card Body: Optional Goal Progress + 1-line Prompt + 2-line Reply/Progress */}
        <div className="min-w-0 px-4 py-2.5">
          {pane.goalProgress && (pane.goalProgress.active || pane.goalProgress.totalSteps > 0) && (
            <GoalProgressCompact progress={pane.goalProgress} className="mb-2.5" />
          )}
          <PaneCardContextBody pane={pane} isAttention={isAttentionVariant} />
        </div>
      </div>

      {/* Card Footer */}
      <div className="flex min-w-0 items-center justify-between gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-inset)]/40 px-4 py-2 text-[11px] text-[var(--text-muted)] tabular-nums">
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <AgentBadge kind={pane.agentKind} isAgent={pane.isAgent} agyVariant={pane.agyVariant} />
          <OverviewSourceTag pane={pane} />
          <span className="truncate font-mono-code font-medium text-[var(--text-secondary)]">
            {pane.target}
          </span>
          {windowName && (
            <span
              className="truncate rounded bg-[var(--bg-surface-2)]/85 px-1.5 py-0.5 text-[10.5px] text-[var(--text-secondary)]"
              title={t('overview.windowTooltip', { name: windowName })}
            >
              {windowName}
            </span>
          )}
          {multiHost && (
            <span className="truncate rounded bg-[var(--bg-surface-2)] px-1.5 py-0.5 text-[10px]">
              {localizeHostName(pane.hostName, pane.hostId === 'local', locale)}
            </span>
          )}
        </div>
        {pane.currentPath && (
          <span
            className="flex min-w-0 max-w-[44%] shrink items-center gap-1 truncate font-mono-code"
            title={pane.currentPath}
          >
            <Folder className="h-3 w-3 shrink-0 opacity-70" />
            <span className="truncate">{shortenPath(pane.currentPath)}</span>
          </span>
        )}
      </div>
    </div>
  );
}

export function OverviewStage({
  scopeLabel,
  hosts,
  panes,
  archivedPanes = [],
  attentionQueue,
  onlyAgents,
  onToggleOnlyAgents,
  onSelectPane,
  onSetPaneArchived,
  onJumpNextUnread,
  onMarkAllRead,
  onOpenHostManager,
  jumpRequest = null,
}: OverviewStageProps) {
  const { locale, t } = useI18n();
  const [now, setNow] = useState(() => Date.now());
  const [expandedOverviewArchived, setExpandedOverviewArchived] = useState<Record<string, boolean>>(
    {},
  );
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 5000);
    return () => window.clearInterval(id);
  }, []);

  // Ensure active overview counters & primary sections strictly exclude archived panes
  const activeOnlyPanes = useMemo(() => panes.filter((p) => !p.archived), [panes]);
  const archivedOnlyPanes = useMemo(() => {
    const seen = new Set<string>();
    const list: PaneInfo[] = [];
    for (const p of archivedPanes) {
      if (p.archived && !seen.has(p.key)) {
        seen.add(p.key);
        list.push(p);
      }
    }
    for (const p of panes) {
      if (p.archived && !seen.has(p.key)) {
        seen.add(p.key);
        list.push(p);
      }
    }
    return list;
  }, [archivedPanes, panes]);

  const [collapsedSessions, setCollapsedSessions] = useState<Record<string, boolean>>(() =>
    readCollapsedSessions(),
  );
  useEffect(() => {
    try {
      window.localStorage.setItem(
        OVERVIEW_COLLAPSED_STORAGE_KEY,
        JSON.stringify(collapsedSessions),
      );
    } catch {
      // Ignore storage quota or privacy mode errors
    }
  }, [collapsedSessions]);

  const [recentCollapsed, setRecentCollapsed] = useState<boolean>(() => readRecentCollapsed());
  const [showAllRecent, setShowAllRecent] = useState(false);
  useEffect(() => {
    try {
      window.localStorage.setItem(
        OVERVIEW_RECENT_COLLAPSED_STORAGE_KEY,
        recentCollapsed ? 'true' : 'false',
      );
    } catch {
      // Ignore storage quota or privacy mode errors
    }
  }, [recentCollapsed]);

  const [tocWidth, setTocWidth] = useState<number>(() => readTocWidth());
  const [tocCollapsed, setTocCollapsed] = useState<boolean>(() => readTocCollapsed());
  const [isResizingToc, setIsResizingToc] = useState(false);

  useEffect(() => {
    try {
      window.localStorage.setItem(OVERVIEW_TOC_WIDTH_STORAGE_KEY, String(tocWidth));
    } catch {
      // Ignore storage quota or privacy mode errors
    }
  }, [tocWidth]);

  useEffect(() => {
    try {
      window.localStorage.setItem(
        OVERVIEW_TOC_COLLAPSED_STORAGE_KEY,
        tocCollapsed ? 'true' : 'false',
      );
    } catch {
      // Ignore storage quota or privacy mode errors
    }
  }, [tocCollapsed]);

  const tocResizeCleanupRef = useRef<(() => void) | null>(null);
  const suppressTocToggleClickRef = useRef(false);
  useEffect(() => {
    return () => {
      tocResizeCleanupRef.current?.();
      tocResizeCleanupRef.current = null;
    };
  }, []);

  const handleTocResizeStart = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (tocCollapsed || e.button !== 0) return;
      tocResizeCleanupRef.current?.();

      const startX = e.clientX;
      const startWidth = tocWidth;
      let moved = false;
      let prevUserSelect = '';
      let prevCursor = '';

      const activateDrag = () => {
        if (moved) return;
        moved = true;
        prevUserSelect = document.body.style.userSelect;
        prevCursor = document.body.style.cursor;
        document.body.style.userSelect = 'none';
        document.body.style.cursor = 'col-resize';
        setIsResizingToc(true);
      };

      const handleMove = (moveEvent: PointerEvent) => {
        const delta = startX - moveEvent.clientX;
        if (!moved && Math.abs(delta) < 3) return;
        activateDrag();
        setTocWidth(clampTocWidth(startWidth + delta));
      };

      const finish = () => {
        window.removeEventListener('pointermove', handleMove);
        window.removeEventListener('pointerup', finish);
        window.removeEventListener('pointercancel', finish);
        if (moved) {
          document.body.style.userSelect = prevUserSelect;
          document.body.style.cursor = prevCursor;
          setIsResizingToc(false);
          suppressTocToggleClickRef.current = true;
          window.setTimeout(() => {
            suppressTocToggleClickRef.current = false;
          }, 0);
        }
        tocResizeCleanupRef.current = null;
      };

      tocResizeCleanupRef.current = finish;
      window.addEventListener('pointermove', handleMove);
      window.addEventListener('pointerup', finish);
      window.addEventListener('pointercancel', finish);
    },
    [tocCollapsed, tocWidth],
  );

  const [highlightedTarget, setHighlightedTarget] = useState<string | null>(null);
  const [activeTocId, setActiveTocId] = useState<string | null>(null);

  const highlightTimerRef = useRef<number | null>(null);
  const highlightRafRef = useRef<number | null>(null);
  const scrollJumpRafRef = useRef<number | null>(null);
  const scrollSpyRafRef = useRef<number | null>(null);
  const tocLockUntilRef = useRef<number>(0);

  const scrollViewportRef = useRef<HTMLDivElement | null>(null);
  const sectionRefs = useRef<Record<OverviewSectionKey, HTMLElement | null>>({
    attention: null,
    unread: null,
    active: null,
    recent: null,
    sessions: null,
  });
  const sessionRefs = useRef<Record<string, HTMLDivElement | null>>({});

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current) window.clearTimeout(highlightTimerRef.current);
      if (highlightRafRef.current) window.cancelAnimationFrame(highlightRafRef.current);
      if (scrollJumpRafRef.current) window.cancelAnimationFrame(scrollJumpRafRef.current);
      if (scrollSpyRafRef.current) window.cancelAnimationFrame(scrollSpyRafRef.current);
    };
  }, []);

  // Section 1: Needs Attention (priority ordered from attentionQueue + fallback safety)
  const { attentionPanes, attentionKeys } = useMemo(() => {
    const queueAttentionPanes = attentionQueue
      .filter((i) => i.bucket === 'needs_attention' && !i.pane.archived)
      .map((i) => i.pane);
    const queueAttentionKeySet = new Set(queueAttentionPanes.map((p) => p.key));
    const list = [
      ...queueAttentionPanes,
      ...activeOnlyPanes.filter(
        (p) => p.status === 'needs_attention' && !queueAttentionKeySet.has(p.key),
      ),
    ];
    return {
      attentionPanes: list,
      attentionKeys: new Set(list.map((p) => p.key)),
    };
  }, [activeOnlyPanes, attentionQueue]);

  // Section 2: Unread Completed (includes follow-up replies answered inside active monitoring/Goal/Swarm panes)
  const { unreadCompletedPanes, unreadKeys } = useMemo(() => {
    const list = activeOnlyPanes
      .filter(
        (p) =>
          !attentionKeys.has(p.key) &&
          (!isActivePane(p) || isDualMonitoringUnreadPane(p)) &&
          p.unread &&
          p.status !== 'needs_attention',
      )
      .sort((a, b) => {
        const aTime = a.lastCompletedAt ?? a.lastActivityAt;
        const bTime = b.lastCompletedAt ?? b.lastActivityAt;
        if (bTime !== aTime) return bTime - aTime;
        return (b.latestReply?.capturedAt ?? 0) - (a.latestReply?.capturedAt ?? 0);
      });
    return {
      unreadCompletedPanes: list,
      unreadKeys: new Set(list.map((p) => p.key)),
    };
  }, [activeOnlyPanes, attentionKeys]);

  // Section 3: Unified Running & Continuous Supervision (Goal / Schedule / Swarm)
  const { activePanes, activeKeys } = useMemo(() => {
    const list = activeOnlyPanes
      .filter((p) => !attentionKeys.has(p.key) && isActivePane(p))
      .sort((a, b) => {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
        const aTime = a.lastPromptAt ?? a.lastActivityAt;
        const bTime = b.lastPromptAt ?? b.lastActivityAt;
        if (bTime !== aTime) return bTime - aTime;
        const sessionCmp = compareNatural(a.sessionName, b.sessionName);
        if (sessionCmp !== 0) return sessionCmp;
        if (a.windowIndex !== b.windowIndex) return a.windowIndex - b.windowIndex;
        return a.paneIndex - b.paneIndex;
      });
    return {
      activePanes: list,
      activeKeys: new Set(list.map((p) => p.key)),
    };
  }, [activeOnlyPanes, attentionKeys]);

  // Section 3.5: Recent Completed (chronological completed conversations, newest first;
  // strictly excludes running, monitoring, Goal/Swarm active, needs_attention, and error panes)
  const recentCompletedPanes = useMemo(() => {
    return activeOnlyPanes
      .filter(
        (p) =>
          !attentionKeys.has(p.key) &&
          !unreadKeys.has(p.key) &&
          !activeKeys.has(p.key) &&
          !isActivePane(p) &&
          p.status !== 'needs_attention' &&
          p.status !== 'error' &&
          (p.lastCompletedAt !== null || Boolean(p.latestReply)),
      )
      .sort((a, b) => {
        const completedDiff = getCompletedTimestamp(b) - getCompletedTimestamp(a);
        if (completedDiff !== 0) return completedDiff;
        if (b.lastActivityAt !== a.lastActivityAt) return b.lastActivityAt - a.lastActivityAt;
        return a.key.localeCompare(b.key);
      });
  }, [activeKeys, activeOnlyPanes, attentionKeys, unreadKeys]);

  // Section 4: Structured Session Grouping for active panes + per-group archived drawer
  const { sessionGroups, hasMultipleHostsInScope } = useMemo(() => {
    const sortedHosts = [...hosts].sort((a, b) => {
      if (a.isLocal !== b.isLocal) return a.isLocal ? -1 : 1;
      if (a.order !== b.order) return a.order - b.order;
      return 0;
    });
    const hostOrderMap = new Map<string, number>();
    sortedHosts.forEach((h, idx) => hostOrderMap.set(h.id, idx));

    const map = new Map<string, SessionGroup>();
    const hostSet = new Set<string>();

    const ensureGroup = (pane: PaneInfo): SessionGroup => {
      hostSet.add(pane.hostId);
      const groupKey = `${pane.hostId}::${pane.sessionName}`;
      let group = map.get(groupKey);
      if (!group) {
        group = {
          groupKey,
          slug: '',
          hostId: pane.hostId,
          hostName: localizeHostName(pane.hostName, pane.hostId === 'local', locale),
          sessionId: pane.sessionId,
          sessionName: pane.sessionName,
          panes: [],
          archivedPanes: [],
          attentionCount: 0,
          unreadCount: 0,
          runningCount: 0,
          monitoringCount: 0,
        };
        map.set(groupKey, group);
      }
      return group;
    };

    for (const pane of activeOnlyPanes) {
      const group = ensureGroup(pane);
      group.panes.push(pane);

      if (pane.status === 'needs_attention') {
        group.attentionCount += 1;
      } else if (pane.status === 'running') {
        group.runningCount += 1;
      } else if (pane.status === 'monitoring' || Boolean(pane.goalProgress?.active)) {
        group.monitoringCount += 1;
        if (isDualMonitoringUnreadPane(pane)) {
          group.unreadCount += 1;
        }
      } else if (pane.unread) {
        group.unreadCount += 1;
      }
    }

    for (const pane of archivedOnlyPanes) {
      const group = ensureGroup(pane);
      group.archivedPanes.push(pane);
    }

    const groups = Array.from(map.values()).sort((a, b) => {
      const hostOrderA = hostOrderMap.get(a.hostId) ?? (a.hostId === 'local' ? -1 : 9999);
      const hostOrderB = hostOrderMap.get(b.hostId) ?? (b.hostId === 'local' ? -1 : 9999);
      if (hostOrderA !== hostOrderB) return hostOrderA - hostOrderB;
      return compareNatural(a.sessionName, b.sessionName);
    });

    const multipleHostsInScope = hostSet.size > 1;
    const usedSlugs = new Set<string>();

    for (const group of groups) {
      group.panes.sort((a, b) => {
        if (a.windowIndex !== b.windowIndex) return a.windowIndex - b.windowIndex;
        if (a.paneIndex !== b.paneIndex) return a.paneIndex - b.paneIndex;
        return a.key.localeCompare(b.key);
      });
      group.archivedPanes.sort((a, b) => getCompletedTimestamp(b) - getCompletedTimestamp(a));

      const baseSlug = multipleHostsInScope
        ? `${toSafeSlug(group.hostId)}-${toSafeSlug(group.sessionName)}`
        : toSafeSlug(group.sessionName);
      let candidate = baseSlug;
      let suffix = 2;
      while (usedSlugs.has(candidate)) {
        candidate = `${baseSlug}-${suffix}`;
        suffix += 1;
      }
      usedSlugs.add(candidate);
      group.slug = candidate;
    }

    return {
      sessionGroups: groups,
      hasMultipleHostsInScope: multipleHostsInScope,
    };
  }, [activeOnlyPanes, archivedOnlyPanes, hosts, locale]);

  const needsAttentionCount = attentionPanes.length;
  const unreadCompletedCount = unreadCompletedPanes.length;
  const activeCount = activePanes.length;
  const recentCompletedCount = recentCompletedPanes.length;
  const visibleRecentPanes = showAllRecent
    ? recentCompletedPanes
    : recentCompletedPanes.slice(0, RECENT_DEFAULT_LIMIT);
  const hasUnreadOrAttention = needsAttentionCount + unreadCompletedCount > 0;
  const multiHost = hosts.length > 1;

  const collapsedSessionCount = useMemo(
    () => sessionGroups.reduce((acc, g) => acc + (collapsedSessions[g.groupKey] ? 1 : 0), 0),
    [collapsedSessions, sessionGroups],
  );
  const allSessionsCollapsed =
    sessionGroups.length > 0 && collapsedSessionCount === sessionGroups.length;

  const toggleSession = useCallback((groupKey: string) => {
    setCollapsedSessions((prev) => ({ ...prev, [groupKey]: !prev[groupKey] }));
  }, []);

  const collapseAllSessions = useCallback(() => {
    setCollapsedSessions((prev) => {
      const next = { ...prev };
      for (const g of sessionGroups) {
        next[g.groupKey] = true;
      }
      return next;
    });
  }, [sessionGroups]);

  const expandAllSessions = useCallback(() => {
    setCollapsedSessions((prev) => {
      const next = { ...prev };
      for (const g of sessionGroups) {
        delete next[g.groupKey];
      }
      return next;
    });
  }, [sessionGroups]);

  const triggerHighlight = useCallback((targetId: string) => {
    if (highlightTimerRef.current) {
      window.clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = null;
    }
    if (highlightRafRef.current) {
      window.cancelAnimationFrame(highlightRafRef.current);
      highlightRafRef.current = null;
    }
    // Reset then re-apply on next frame so repeated clicks replay the 1.2s ring flash cleanly
    setHighlightedTarget(null);
    highlightRafRef.current = window.requestAnimationFrame(() => {
      setHighlightedTarget(targetId);
      highlightTimerRef.current = window.setTimeout(() => {
        setHighlightedTarget(null);
        highlightTimerRef.current = null;
      }, 1250);
    });
  }, []);

  const scrollElementIntoViewport = useCallback((el: HTMLElement) => {
    const container = scrollViewportRef.current;
    if (!container) {
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
      return;
    }
    const containerRect = container.getBoundingClientRect();
    const elRect = el.getBoundingClientRect();
    const targetTop = container.scrollTop + (elRect.top - containerRect.top) - 8;
    container.scrollTo({ top: Math.max(0, targetTop), behavior: 'smooth' });
  }, []);

  const jumpToSection = useCallback(
    (section: OverviewSectionKey) => {
      const targetEl = sectionRefs.current[section];
      if (!targetEl) return;
      const targetId = `section:${section}`;

      if (section === 'recent') {
        tocLockUntilRef.current = Date.now() + 700;
        setActiveTocId(targetId);
        // Auto-expand collapsed Recent Completed section before scrolling into view
        setRecentCollapsed((prev) => (prev ? false : prev));
        if (scrollJumpRafRef.current) {
          window.cancelAnimationFrame(scrollJumpRafRef.current);
        }
        scrollJumpRafRef.current = window.requestAnimationFrame(() => {
          scrollJumpRafRef.current = null;
          const el = sectionRefs.current.recent;
          if (!el) return;
          scrollElementIntoViewport(el);
          triggerHighlight(targetId);
        });
        return;
      }

      tocLockUntilRef.current = Date.now() + 650;
      setActiveTocId(targetId);
      scrollElementIntoViewport(targetEl);
      triggerHighlight(targetId);
    },
    [scrollElementIntoViewport, triggerHighlight],
  );

  // Handle cross-view jump requests dispatched from TopBar KPI pills
  useEffect(() => {
    if (!jumpRequest) return;
    if (jumpRequest.nonce === lastConsumedJumpNonce) return;
    let rafId: number | null = null;
    const timerId = window.setTimeout(() => {
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        if (jumpRequest.nonce === lastConsumedJumpNonce) return;
        lastConsumedJumpNonce = jumpRequest.nonce;
        jumpToSection(jumpRequest.section);
      });
    }, 60);

    return () => {
      window.clearTimeout(timerId);
      if (rafId !== null) window.cancelAnimationFrame(rafId);
    };
  }, [jumpRequest, jumpToSection]);

  const jumpToSession = useCallback(
    (groupKey: string) => {
      const targetId = `session:${groupKey}`;
      tocLockUntilRef.current = Date.now() + 700;
      setActiveTocId(targetId);

      // Auto-expand collapsed session before scrolling into view
      setCollapsedSessions((prev) => {
        if (!prev[groupKey]) return prev;
        const next = { ...prev };
        delete next[groupKey];
        return next;
      });

      if (scrollJumpRafRef.current) {
        window.cancelAnimationFrame(scrollJumpRafRef.current);
      }
      scrollJumpRafRef.current = window.requestAnimationFrame(() => {
        scrollJumpRafRef.current = null;
        const el = sessionRefs.current[groupKey];
        if (!el) return;
        scrollElementIntoViewport(el);
        triggerHighlight(targetId);
      });
    },
    [scrollElementIntoViewport, triggerHighlight],
  );

  const scrollToTop = useCallback(() => {
    tocLockUntilRef.current = Date.now() + 650;
    const firstSection: OverviewSectionKey =
      needsAttentionCount > 0
        ? 'attention'
        : unreadCompletedCount > 0
          ? 'unread'
          : activeCount > 0
            ? 'active'
            : recentCompletedCount > 0
              ? 'recent'
              : 'sessions';
    setActiveTocId(`section:${firstSection}`);
    scrollViewportRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
  }, [activeCount, needsAttentionCount, recentCompletedCount, unreadCompletedCount]);

  // Scroll-spy on scrollViewportRef (throttled via requestAnimationFrame)
  const computeActiveToc = useCallback(() => {
    if (Date.now() < tocLockUntilRef.current) return;
    const container = scrollViewportRef.current;
    if (!container || (activeOnlyPanes.length === 0 && archivedOnlyPanes.length === 0)) {
      setActiveTocId(null);
      return;
    }

    const candidates: Array<{ id: string; el: HTMLElement }> = [];
    const orderedSections: OverviewSectionKey[] = [
      'attention',
      'unread',
      'active',
      'recent',
      'sessions',
    ];
    for (const sec of orderedSections) {
      const el = sectionRefs.current[sec];
      if (el) candidates.push({ id: `section:${sec}`, el });
    }
    for (const g of sessionGroups) {
      const el = sessionRefs.current[g.groupKey];
      if (el) candidates.push({ id: `session:${g.groupKey}`, el });
    }

    if (candidates.length === 0) {
      setActiveTocId(null);
      return;
    }

    if (container.scrollTop <= 8) {
      setActiveTocId(candidates[0]!.id);
      return;
    }

    const atBottom = container.scrollTop + container.clientHeight >= container.scrollHeight - 8;
    if (atBottom) {
      setActiveTocId(candidates[candidates.length - 1]!.id);
      return;
    }

    const activationLine = container.getBoundingClientRect().top + 52;
    let current = candidates[0]!.id;
    for (const item of candidates) {
      if (item.el.getBoundingClientRect().top <= activationLine) {
        current = item.id;
      } else {
        break;
      }
    }
    setActiveTocId(current);
  }, [activeOnlyPanes.length, archivedOnlyPanes.length, recentCollapsed, recentCompletedCount, sessionGroups]);

  useEffect(() => {
    const container = scrollViewportRef.current;
    if (!container) return;

    const releaseTocLock = () => {
      tocLockUntilRef.current = 0;
    };

    const handleScroll = () => {
      if (scrollSpyRafRef.current !== null) return;
      scrollSpyRafRef.current = window.requestAnimationFrame(() => {
        scrollSpyRafRef.current = null;
        computeActiveToc();
      });
    };

    computeActiveToc();
    container.addEventListener('scroll', handleScroll, { passive: true });
    container.addEventListener('wheel', releaseTocLock, { passive: true });
    container.addEventListener('pointerdown', releaseTocLock, { passive: true });

    return () => {
      container.removeEventListener('scroll', handleScroll);
      container.removeEventListener('wheel', releaseTocLock);
      container.removeEventListener('pointerdown', releaseTocLock);
      if (scrollSpyRafRef.current !== null) {
        window.cancelAnimationFrame(scrollSpyRafRef.current);
        scrollSpyRafRef.current = null;
      }
    };
  }, [computeActiveToc]);

  const tocStatusItems: Array<{
    id: OverviewSectionKey;
    label: string;
    count: number;
    dotClass: string;
  }> = [
    {
      id: 'attention',
      label: t('overview.secAttention'),
      count: needsAttentionCount,
      dotClass: 'bg-[var(--color-attention)]',
    },
    {
      id: 'unread',
      label: t('overview.secUnread'),
      count: unreadCompletedCount,
      dotClass: 'bg-[var(--color-completed)]',
    },
    {
      id: 'active',
      label: t('overview.secActive'),
      count: activeCount,
      dotClass: 'bg-[var(--color-running)]',
    },
    {
      id: 'recent',
      label: t('overview.secRecent'),
      count: recentCompletedCount,
      dotClass: 'bg-[var(--color-completed)]/70',
    },
    {
      id: 'sessions',
      label: t('overview.secSessions'),
      count: activeOnlyPanes.length,
      dotClass: 'bg-[var(--color-accent)]',
    },
  ];

  const isCompletelyEmpty = activeOnlyPanes.length === 0 && archivedOnlyPanes.length === 0;

  return (
    <main
      aria-label={t('overview.mainAria', { scope: scopeLabel })}
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
    >
      {/* Main Content Area: Scroll Viewport + Resizable/Collapsible Right Quick-Jump Outline Menu */}
      {isCompletelyEmpty ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto text-center">
          <div className="flex h-10 w-10 items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-1)] text-[var(--text-muted)]">
            <Terminal className="h-5 w-5" strokeWidth={1.6} />
          </div>
          <h2 className="mt-3 text-[14px] font-semibold text-[var(--text-primary)]">
            {onlyAgents ? t('overview.emptyAgentsTitle') : t('overview.emptyPanesTitle')}
          </h2>
          <p className="mt-1 max-w-sm text-[12px] text-[var(--text-secondary)]">
            {onlyAgents ? t('overview.emptyAgentsHint') : t('overview.emptyPanesHint')}
          </p>
          <div className="mt-4 flex items-center gap-2">
            {onlyAgents && (
              <button
                type="button"
                onClick={() => onToggleOnlyAgents(false)}
                className="h-8 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface-1)] px-3 text-[12px] font-medium text-[var(--text-primary)] hover:border-[var(--border-hover)]"
              >
                {t('overview.showAllTerminals')}
              </button>
            )}
            <button
              type="button"
              onClick={onOpenHostManager}
              className="inline-flex h-8 items-center gap-1.5 rounded-md bg-[var(--color-accent)] px-3 text-[12px] font-medium text-[var(--color-accent-fg)] hover:bg-[var(--color-accent-hover)]"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>{t('overview.manageHosts')}</span>
            </button>
          </div>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 overflow-hidden">
          {/* Left/Center Scrollable Viewport */}
          <div ref={scrollViewportRef} className="min-h-0 flex-1 overflow-y-auto pr-1">
            <div className="mx-auto max-w-6xl space-y-5 px-2 pt-1 pb-6">
              {activeOnlyPanes.length === 0 && archivedOnlyPanes.length > 0 && (
                <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-1)] px-4 py-3 text-[12px]">
                  <div className="flex items-center gap-2 font-semibold text-[var(--text-primary)]">
                    <Archive className="h-4 w-4 text-[var(--text-muted)]" />
                    <span>{t('archive.overviewOnlyArchivedTitle')}</span>
                  </div>
                  <p className="mt-1 mb-0 text-[var(--text-secondary)]">
                    {t('archive.overviewOnlyArchivedHint')}
                  </p>
                </div>
              )}

              {/* Section 1: Needs Confirmation */}
              {attentionPanes.length > 0 && (
                <section
                  id="overview-section-attention"
                  ref={(el) => {
                    sectionRefs.current.attention = el;
                  }}
                  style={SECTION_FLASH_STYLES.attention}
                  className={clsx(
                    'scroll-mt-2 rounded-xl px-2 py-2',
                    highlightedTarget === 'section:attention' && 'am-section-flash',
                  )}
                >
                  <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="h-2 w-2 rounded-full bg-[var(--color-attention)] am-pulse-attention" />
                      <h2 className="text-[13px] font-semibold tracking-wide text-[var(--text-primary)]">
                        {t('overview.secAttention')}
                      </h2>
                      <span className="rounded-full bg-[var(--bg-attention-tint)] px-2 py-0.5 text-[11px] font-semibold text-[var(--color-attention)] tabular-nums">
                        {attentionPanes.length}
                      </span>
                    </div>

                    {hasUnreadOrAttention && (
                      <button
                        type="button"
                        onClick={onJumpNextUnread}
                        className="inline-flex h-7 items-center gap-1 rounded-md bg-[var(--color-accent)] px-2.5 text-[11.5px] font-medium text-[var(--color-accent-fg)] transition-all duration-150 hover:bg-[var(--color-accent-hover)] active:scale-[0.97]"
                      >
                        <span>{t('overview.handleNext')}</span>
                        <ArrowRight className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>

                  <div className="divide-y divide-[var(--border-subtle)] overflow-hidden rounded-lg border border-[var(--border-attention)] bg-[var(--bg-surface-1)]">
                    {attentionPanes.map((pane) => {
                      const title = getPaneDisplayTitle(pane, locale);
                      const ctx = resolveCardContext(pane, true, locale);
                      return (
                        <button
                          key={pane.key}
                          type="button"
                          onClick={() => onSelectPane(pane.key)}
                          className="flex w-full items-start justify-between gap-4 px-4 py-3 text-left transition-colors hover:bg-[var(--bg-hover)]"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="truncate text-[13px] font-semibold text-[var(--text-primary)]">
                                {title}
                              </span>
                              <AgentBadge kind={pane.agentKind} isAgent={pane.isAgent} agyVariant={pane.agyVariant} />
                              <OverviewSourceTag pane={pane} />
                              <span className="font-mono-code text-[11px] text-[var(--text-muted)] tabular-nums">
                                {pane.target}
                              </span>
                              {multiHost && (
                                <span className="rounded bg-[var(--bg-surface-2)] px-1.5 py-0.5 text-[11px] text-[var(--text-secondary)]">
                                  {localizeHostName(pane.hostName, pane.hostId === 'local', locale)}
                                </span>
                              )}
                            </div>
                            {ctx.prompt && (
                              <div
                                className="mt-1.5 flex min-w-0 items-center gap-1.5"
                                data-card-prompt="true"
                                title={ctx.prompt}
                              >
                                <span className="inline-flex h-[17px] shrink-0 items-center rounded border border-[var(--border-accent)]/55 bg-[var(--bg-accent-tint)] px-1.5 text-[10px] font-semibold leading-none text-[var(--color-accent)]">
                                  {t('queue.promptBadge')}
                                </span>
                                <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-[var(--text-primary)]">
                                  {ctx.prompt}
                                </span>
                              </div>
                            )}
                            <p className="mt-1 line-clamp-2 text-[12px] text-[var(--color-attention)]">
                              {ctx.text}
                            </p>
                          </div>

                          <div className="flex shrink-0 items-center gap-2.5 pt-0.5">
                            <span className="text-[11px] whitespace-nowrap text-[var(--text-muted)] tabular-nums">
                              {formatRelativeTime(pane.lastPromptAt ?? pane.lastActivityAt, now, locale)}
                            </span>
                            <span className="inline-flex h-7 items-center gap-1 rounded bg-[var(--bg-attention-tint)] px-2.5 text-[11px] font-medium text-[var(--color-attention)]">
                              <span>{t('overview.goHandle')}</span>
                              <ArrowRight className="h-3 w-3" />
                            </span>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </section>
              )}

              {/* Section 2: Unread Completed */}
              {unreadCompletedPanes.length > 0 && (
                <section
                  id="overview-section-unread"
                  ref={(el) => {
                    sectionRefs.current.unread = el;
                  }}
                  style={SECTION_FLASH_STYLES.unread}
                  className={clsx(
                    'scroll-mt-2 rounded-xl px-2 py-2',
                    highlightedTarget === 'section:unread' && 'am-section-flash',
                  )}
                >
                  <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="h-2 w-2 rounded-full bg-[var(--color-completed)]" />
                      <h2 className="text-[13px] font-semibold tracking-wide text-[var(--text-primary)]">
                        {t('overview.secUnread')}
                      </h2>
                      <span className="rounded-full bg-[var(--bg-completed-tint)] px-2 py-0.5 text-[11px] font-semibold text-[var(--color-completed)] tabular-nums">
                        {unreadCompletedPanes.length}
                      </span>
                    </div>

                    <div className="flex items-center gap-1.5">
                      {unreadCompletedCount > 0 && (
                        <button
                          type="button"
                          onClick={onMarkAllRead}
                          className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--border-panel)] bg-[var(--bg-surface-2)] px-2.5 text-[11.5px] font-medium text-[var(--text-secondary)] transition-all duration-150 hover:border-[var(--border-hover)] hover:text-[var(--text-primary)] active:scale-[0.97]"
                        >
                          <CheckCheck className="h-3.5 w-3.5" />
                          <span>{t('overview.markAllRead')}</span>
                        </button>
                      )}
                      {needsAttentionCount === 0 && hasUnreadOrAttention && (
                        <button
                          type="button"
                          onClick={onJumpNextUnread}
                          className="inline-flex h-7 items-center gap-1 rounded-md bg-[var(--color-accent)] px-2.5 text-[11.5px] font-medium text-[var(--color-accent-fg)] transition-all duration-150 hover:bg-[var(--color-accent-hover)] active:scale-[0.97]"
                        >
                          <span>{t('overview.handleNext')}</span>
                          <ArrowRight className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="grid grid-cols-1 gap-3.5 lg:grid-cols-2">
                    {unreadCompletedPanes.map((pane) => (
                      <OverviewPaneCard
                        key={pane.key}
                        pane={pane}
                        now={now}
                        multiHost={multiHost}
                        variant="unread"
                        onSelect={onSelectPane}
                      />
                    ))}
                  </div>
                </section>
              )}

              {/* Section 3: Running & Supervising */}
              {activePanes.length > 0 && (
                <section
                  id="overview-section-active"
                  ref={(el) => {
                    sectionRefs.current.active = el;
                  }}
                  style={SECTION_FLASH_STYLES.active}
                  className={clsx(
                    'scroll-mt-2 rounded-xl px-2 py-2',
                    highlightedTarget === 'section:active' && 'am-section-flash',
                  )}
                >
                  <div className="mb-3 flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <Radar className="h-4 w-4 text-[var(--color-running)] am-pulse-attention" />
                      <h2 className="text-[13px] font-semibold tracking-wide text-[var(--text-primary)]">
                        {t('overview.secActive')}
                      </h2>
                      <span className="rounded-full bg-[var(--bg-running-tint)] px-2 py-0.5 text-[11px] font-semibold text-[var(--color-running)] tabular-nums">
                        {activePanes.length}
                      </span>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 gap-3.5 lg:grid-cols-2">
                    {activePanes.map((pane) => {
                      const hasGoalCard = Boolean(
                        pane.status === 'monitoring' ||
                          pane.goalProgress?.active ||
                          (pane.goalProgress && pane.goalProgress.totalSteps > 0),
                      );
                      if (!hasGoalCard) {
                        return (
                          <OverviewPaneCard
                            key={pane.key}
                            pane={pane}
                            now={now}
                            multiHost={multiHost}
                            variant="running"
                            onSelect={onSelectPane}
                          />
                        );
                      }

                      const title = getPaneDisplayTitle(pane, locale);
                      const isRunning = pane.status === 'running';
                      const dualMonitoringUnread = isDualMonitoringUnreadPane(pane);
                      const goalLampBucket =
                        !isRunning && pane.status !== 'monitoring' ? 'monitoring' : undefined;

                      return (
                        <div
                          key={pane.key}
                          role="button"
                          tabIndex={0}
                          data-dual-status={dualMonitoringUnread ? 'monitoring-completed' : undefined}
                          onClick={() => onSelectPane(pane.key)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              onSelectPane(pane.key);
                            }
                          }}
                          className={clsx(
                            'am-card group flex min-w-0 cursor-pointer flex-col justify-between overflow-hidden text-left active:scale-[0.995]',
                            isRunning
                              ? 'border-[var(--border-running)]/80'
                              : dualMonitoringUnread
                                ? 'border-[var(--border-monitoring)] border-l-2 border-l-[var(--color-completed)]'
                                : 'border-[var(--border-monitoring)]',
                          )}
                        >
                          <div className="min-w-0">
                            <div
                              style={
                                dualMonitoringUnread
                                  ? {
                                      background:
                                        'linear-gradient(90deg, var(--bg-completed-tint) 0%, var(--bg-monitoring-tint) 100%)',
                                    }
                                  : undefined
                              }
                              className={clsx(
                                'relative flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-4 py-2.5',
                                dualMonitoringUnread
                                  ? ''
                                  : isRunning
                                    ? 'bg-[var(--bg-running-tint)]/45'
                                    : 'bg-[var(--bg-monitoring-tint)]/55',
                              )}
                            >
                              <div className="flex min-w-0 items-center gap-2">
                                <StatusLamp
                                  status={pane.status}
                                  unread={dualMonitoringUnread}
                                  monitoringReplyUnread={pane.monitoringReplyUnread}
                                  pinned={pane.pinned}
                                  bucket={goalLampBucket}
                                />
                                <span
                                  className="truncate text-[13px] font-semibold text-[var(--text-primary)]"
                                  title={title}
                                >
                                  {title}
                                </span>
                              </div>
                              <div className="flex shrink-0 items-center gap-2 tabular-nums">
                                <StatusLamp
                                  status={pane.status}
                                  unread={dualMonitoringUnread}
                                  monitoringReplyUnread={pane.monitoringReplyUnread}
                                  bucket={goalLampBucket}
                                  showLabel
                                  compact
                                />
                                <span className="text-[11px] whitespace-nowrap text-[var(--text-muted)]">
                                  {formatRelativeTime(pane.lastPromptAt ?? pane.lastActivityAt, now, locale)}
                                </span>
                              </div>
                              {isRunning && (
                                <div
                                  className="pointer-events-none absolute inset-x-0 bottom-0 h-[2px] overflow-hidden"
                                  aria-hidden="true"
                                >
                                  <div className="am-running-shimmer h-full w-2/5 bg-[var(--color-running)] opacity-75" />
                                </div>
                              )}
                            </div>

                            <div className="space-y-2.5 px-4 py-3">
                              {pane.goalProgress && (
                                <GoalChecklistView progress={pane.goalProgress} maxItems={4} />
                              )}
                              <div className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-inset)]/55 px-2.5 py-2">
                                <PaneCardContextBody pane={pane} compact />
                              </div>
                            </div>
                          </div>

                          <div className="flex min-w-0 items-center justify-between gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-inset)]/40 px-4 py-2 text-[11px] text-[var(--text-muted)] tabular-nums">
                            <div className="flex min-w-0 flex-1 items-center gap-1.5">
                              <AgentBadge kind={pane.agentKind} isAgent={pane.isAgent} agyVariant={pane.agyVariant} />
                              <OverviewSourceTag pane={pane} />
                              <span className="truncate font-mono-code font-medium text-[var(--text-secondary)]">
                                {pane.target}
                              </span>
                              {multiHost && (
                                <span className="truncate rounded bg-[var(--bg-surface-2)] px-1.5 py-0.5 text-[10px]">
                                  {localizeHostName(pane.hostName, pane.hostId === 'local', locale)}
                                </span>
                              )}
                            </div>
                            {pane.currentPath && (
                              <span
                                className="flex min-w-0 max-w-[44%] shrink items-center gap-1 truncate font-mono-code"
                                title={pane.currentPath}
                              >
                                <Folder className="h-3 w-3 shrink-0 opacity-70" />
                                <span className="truncate">{shortenPath(pane.currentPath)}</span>
                              </span>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </section>
              )}

              {/* Section 3.5: 最近完成 (Collapsible Chronological Completed Stream) */}
              {recentCompletedPanes.length > 0 && (
                <section
                  id="overview-section-recent"
                  ref={(el) => {
                    sectionRefs.current.recent = el;
                  }}
                  style={SECTION_FLASH_STYLES.recent}
                  className={clsx(
                    'scroll-mt-2 rounded-xl px-2 py-2',
                    highlightedTarget === 'section:recent' && 'am-section-flash',
                  )}
                >
                  <div
                    className={clsx(
                      'flex flex-wrap items-center justify-between gap-2',
                      !recentCollapsed && 'mb-2.5',
                    )}
                  >
                    <h2 className="m-0 flex min-w-0 items-center">
                      <button
                        type="button"
                        onClick={() => setRecentCollapsed((prev) => !prev)}
                        aria-expanded={!recentCollapsed}
                        data-recent-toggle="true"
                        className="group -ml-1.5 inline-flex min-w-0 items-center gap-2 rounded-md px-1.5 py-0.5 text-left transition-all duration-150 hover:bg-[var(--bg-hover)] active:scale-[0.98]"
                      >
                        <ChevronDown
                          className={clsx(
                            'h-4 w-4 shrink-0 text-[var(--text-muted)] transition-transform duration-200 group-hover:text-[var(--text-primary)]',
                            recentCollapsed && '-rotate-90',
                          )}
                        />
                        <History className="h-4 w-4 shrink-0 text-[var(--color-completed)]" />
                        <span className="text-[13px] font-semibold tracking-wide text-[var(--text-primary)]">
                          {t('overview.secRecent')}
                        </span>
                        <span className="rounded-full bg-[var(--bg-completed-tint)] px-2 py-0.5 text-[11px] font-semibold text-[var(--color-completed)] tabular-nums">
                          {recentCompletedPanes.length}
                        </span>
                        <span className="whitespace-nowrap text-[11px] font-normal text-[var(--text-muted)]">
                          {t('overview.recentOrderHint')}
                        </span>
                        {recentCollapsed && (
                          <span className="whitespace-nowrap text-[11px] font-normal text-[var(--text-muted)]">
                            {t('overview.collapsedSuffix')}
                          </span>
                        )}
                      </button>
                    </h2>

                    {!recentCollapsed && recentCompletedPanes.length > RECENT_DEFAULT_LIMIT && (
                      <button
                        type="button"
                        onClick={() => setShowAllRecent((prev) => !prev)}
                        data-recent-expand="true"
                        className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface-1)] px-2.5 text-[11.5px] font-medium text-[var(--text-secondary)] transition-all duration-150 hover:border-[var(--border-hover)] hover:text-[var(--text-primary)] active:scale-[0.97] tabular-nums"
                      >
                        {showAllRecent ? (
                          <>
                            <ChevronsDownUp className="h-3.5 w-3.5" />
                            <span>{t('overview.collapseToN', { count: RECENT_DEFAULT_LIMIT })}</span>
                          </>
                        ) : (
                          <>
                            <ChevronsUpDown className="h-3.5 w-3.5" />
                            <span>{t('overview.expandAllCount', { count: recentCompletedPanes.length })}</span>
                          </>
                        )}
                      </button>
                    )}
                  </div>

                  <AnimatePresence initial={false}>
                    {!recentCollapsed && (
                      <motion.div
                        key="overview-recent-body"
                        initial={{ height: 0, opacity: 0 }}
                        animate={{ height: 'auto', opacity: 1 }}
                        exit={{ height: 0, opacity: 0 }}
                        transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
                        className="overflow-hidden"
                      >
                        <div className="grid grid-cols-1 gap-3 px-0.5 pt-0.5 pb-1 xl:grid-cols-2">
                          {visibleRecentPanes.map((pane) => (
                            <RecentCompletedCard
                              key={pane.key}
                              pane={pane}
                              now={now}
                              multiHost={multiHost}
                              onSelect={onSelectPane}
                            />
                          ))}
                        </div>
                      </motion.div>
                    )}
                  </AnimatePresence>
                </section>
              )}

              {/* Section 4: 全部会话 · 按 Session 分组 */}
              <section
                id="overview-section-sessions"
                ref={(el) => {
                  sectionRefs.current.sessions = el;
                }}
                style={SECTION_FLASH_STYLES.sessions}
                className={clsx(
                  'scroll-mt-2 rounded-xl px-2 py-2',
                  highlightedTarget === 'section:sessions' && 'am-section-flash',
                )}
              >
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Layers className="h-4 w-4 text-[var(--color-accent)]" />
                    <h2 className="text-[13px] font-semibold tracking-wide text-[var(--text-primary)]">
                      {t('overview.secSessionsFull')}
                    </h2>
                    <span className="rounded-full bg-[var(--bg-surface-2)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-secondary)] tabular-nums">
                      {activeOnlyPanes.length}
                    </span>
                    <span className="text-[11px] text-[var(--text-muted)] tabular-nums">
                      {t('overview.sessionCount', { count: sessionGroups.length })}
                    </span>
                  </div>

                  {sessionGroups.length > 0 && (
                    <div className="flex items-center gap-1.5">
                      {collapsedSessionCount > 0 && !allSessionsCollapsed && (
                        <button
                          type="button"
                          onClick={expandAllSessions}
                          data-overview-action="section-expand-all"
                          className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface-1)] px-2.5 text-[11.5px] font-medium text-[var(--text-secondary)] transition-all duration-150 hover:border-[var(--border-hover)] hover:text-[var(--text-primary)] active:scale-[0.97]"
                        >
                          <ChevronsUpDown className="h-3.5 w-3.5" />
                          <span>{t('sidebar.expandAll')}</span>
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={allSessionsCollapsed ? expandAllSessions : collapseAllSessions}
                        data-overview-action={
                          allSessionsCollapsed ? 'section-expand-all' : 'section-collapse-all'
                        }
                        className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface-1)] px-2.5 text-[11.5px] font-medium text-[var(--text-secondary)] transition-all duration-150 hover:border-[var(--border-hover)] hover:text-[var(--text-primary)] active:scale-[0.97]"
                      >
                        {allSessionsCollapsed ? (
                          <>
                            <ChevronsUpDown className="h-3.5 w-3.5" />
                            <span>{t('sidebar.expandAll')}</span>
                          </>
                        ) : (
                          <>
                            <ChevronsDownUp className="h-3.5 w-3.5" />
                            <span>{t('sidebar.collapseAll')}</span>
                          </>
                        )}
                      </button>
                    </div>
                  )}
                </div>

                <div className="space-y-3.5">
                  {sessionGroups.map((group) => {
                    const isCollapsed = Boolean(collapsedSessions[group.groupKey]);
                    const isHighlighted = highlightedTarget === `session:${group.groupKey}`;
                    const hasLiveStatus =
                      group.attentionCount > 0 ||
                      group.unreadCount > 0 ||
                      group.runningCount > 0 ||
                      group.monitoringCount > 0;

                    return (
                      <div
                        key={group.groupKey}
                        id={`overview-session-${group.slug}`}
                        data-overview-session={group.groupKey}
                        ref={(el) => {
                          if (el) {
                            sessionRefs.current[group.groupKey] = el;
                          } else {
                            delete sessionRefs.current[group.groupKey];
                          }
                        }}
                        style={SECTION_FLASH_STYLES.sessions}
                        className={clsx(
                          'scroll-mt-2 rounded-[14px] p-[2px]',
                          isHighlighted && 'am-section-flash',
                        )}
                      >
                        <div className="am-panel overflow-hidden">
                          {/* Collapsible Session Header Strip */}
                          <button
                            type="button"
                            onClick={() => toggleSession(group.groupKey)}
                            aria-expanded={!isCollapsed}
                            className={clsx(
                              'flex w-full items-center justify-between gap-3 bg-[var(--bg-header-strip)] px-4 py-2.5 text-left hover:bg-[var(--bg-surface-2)]',
                              !isCollapsed && 'border-b border-[var(--border-subtle)]',
                            )}
                          >
                            <div className="flex min-w-0 items-center gap-2">
                              <ChevronDown
                                className={clsx(
                                  'h-4 w-4 shrink-0 text-[var(--text-muted)] transition-transform duration-200',
                                  isCollapsed && '-rotate-90',
                                )}
                              />
                              {group.sessionId === '$feishu-agent' && (
                                <MessageSquare className="h-3.5 w-3.5 shrink-0 text-[var(--color-accent)]" />
                              )}
                              {group.sessionId === KITTY_SESSION_ID && (
                                <Terminal className="h-3.5 w-3.5 shrink-0 text-[var(--color-cyan)]" />
                              )}
                              {group.sessionId === STANDALONE_SESSION_ID && (
                                <AppWindow className="h-3.5 w-3.5 shrink-0 text-[var(--text-secondary)]" />
                              )}
                              {group.sessionId === ANTIGRAVITY_APP_SESSION_ID && (
                                <Sparkles className="h-3.5 w-3.5 shrink-0 text-[var(--color-monitoring)]" />
                              )}
                              <span className="truncate font-mono-code text-[13px] font-semibold text-[var(--text-primary)]">
                                {group.sessionName}
                              </span>
                              {group.sessionId === '$feishu-agent' && (
                                <span className="shrink-0 rounded border border-[var(--border-accent)]/35 bg-[var(--bg-accent-tint)] px-1.5 py-0.5 text-[10px] font-semibold leading-none text-[var(--color-accent)]">
                                  {t('common.feishuTag')}
                                </span>
                              )}
                              {group.sessionId === ANTIGRAVITY_APP_SESSION_ID && (
                                <span
                                  data-overview-virtual-badge="antigravity_app"
                                  className="shrink-0 rounded border border-[var(--border-monitoring)]/45 bg-[var(--bg-monitoring-tint)]/80 px-1.5 py-0.5 text-[10px] font-semibold leading-none text-[var(--color-monitoring)]"
                                >
                                  {t('common.antigravityApp')}
                                </span>
                              )}
                              {group.sessionId === KITTY_SESSION_ID && (
                                <span className="shrink-0 rounded border border-[var(--border-running)]/45 bg-[var(--bg-running-tint)]/80 px-1.5 py-0.5 text-[10px] font-semibold leading-none text-[var(--color-cyan)]">
                                  {t('common.kittyTag')}
                                </span>
                              )}
                              {group.sessionId === STANDALONE_SESSION_ID && (
                                <span className="shrink-0 rounded border border-[var(--border-panel)] bg-[var(--bg-surface-1)] px-1.5 py-0.5 text-[10px] font-semibold leading-none text-[var(--text-secondary)]">
                                  {t('common.standaloneTag')}
                                </span>
                              )}
                              {multiHost && (
                                <span className="shrink-0 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--text-secondary)]">
                                  {group.hostName}
                                </span>
                              )}
                              <span
                                className="shrink-0 rounded-full bg-[var(--bg-surface-2)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-secondary)] tabular-nums"
                                title={t('overview.paneCountTitle', { count: group.panes.length })}
                              >
                                {group.panes.length}
                              </span>
                            </div>

                            <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5 tabular-nums">
                              {group.attentionCount > 0 && (
                                <span className="inline-flex items-center gap-1 rounded-full border border-[var(--border-attention)]/60 bg-[var(--bg-attention-tint)] px-2 py-0.5 text-[10.5px] font-semibold text-[var(--color-attention)]">
                                  <span className="h-1.5 w-1.5 rounded-full bg-[var(--color-attention)]" />
                                  <span>{t('overview.badgeAttention', { count: group.attentionCount })}</span>
                                </span>
                              )}
                              {group.unreadCount > 0 && (
                                <span className="inline-flex items-center gap-1 rounded-full border border-[var(--border-completed)]/60 bg-[var(--bg-completed-tint)] px-2 py-0.5 text-[10.5px] font-semibold text-[var(--color-completed)]">
                                  <span className="h-1.5 w-1.5 rounded-full bg-[var(--color-completed)]" />
                                  <span>{t('overview.badgeUnread', { count: group.unreadCount })}</span>
                                </span>
                              )}
                              {group.runningCount > 0 && (
                                <span className="inline-flex items-center gap-1 rounded-full border border-[var(--border-running)]/60 bg-[var(--bg-running-tint)] px-2 py-0.5 text-[10.5px] font-semibold text-[var(--color-running)]">
                                  <span className="h-1.5 w-1.5 rounded-full bg-[var(--color-running)]" />
                                  <span>{t('overview.badgeRunning', { count: group.runningCount })}</span>
                                </span>
                              )}
                              {group.monitoringCount > 0 && (
                                <span className="inline-flex items-center gap-1 rounded-full border border-[var(--border-monitoring)]/60 bg-[var(--bg-monitoring-tint)] px-2 py-0.5 text-[10.5px] font-semibold text-[var(--color-monitoring)]">
                                  <span className="h-1.5 w-1.5 rounded-full bg-[var(--color-monitoring)]" />
                                  <span>{t('overview.badgeMonitoring', { count: group.monitoringCount })}</span>
                                </span>
                              )}
                              {group.archivedPanes.length > 0 && (
                                <span
                                  data-overview-archived-pill={group.archivedPanes.length}
                                  className="inline-flex items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--text-muted)]"
                                >
                                  <Archive className="h-2.5 w-2.5 shrink-0 opacity-80" />
                                  <span>
                                    {t('archive.groupArchivedPill', {
                                      count: group.archivedPanes.length,
                                    })}
                                  </span>
                                </span>
                              )}
                              {isCollapsed && !hasLiveStatus && group.archivedPanes.length === 0 && (
                                <span className="text-[11px] text-[var(--text-muted)]">
                                  {t('overview.collapsed')}
                                </span>
                              )}
                            </div>
                          </button>

                          {/* Expanded Session Panes Grid + Optional Collapsed Archived Drawer */}
                          <AnimatePresence initial={false}>
                            {!isCollapsed && (
                              <motion.div
                                key={`session-body-${group.groupKey}`}
                                initial={{ height: 0, opacity: 0 }}
                                animate={{ height: 'auto', opacity: 1 }}
                                exit={{ height: 0, opacity: 0 }}
                                transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
                                className="overflow-hidden"
                              >
                                <div className="space-y-3 bg-[var(--bg-inset)]/45 p-3.5">
                                  {group.panes.length > 0 && (
                                    <div className="grid grid-cols-1 gap-3.5 lg:grid-cols-2">
                                      {group.panes.map((pane) => (
                                        <OverviewPaneCard
                                          key={pane.key}
                                          pane={pane}
                                          now={now}
                                          multiHost={multiHost}
                                          variant={getPaneCardVariant(pane)}
                                          showWindowName
                                          onSelect={onSelectPane}
                                        />
                                      ))}
                                    </div>
                                  )}

                                  {group.archivedPanes.length > 0 && (
                                    <div
                                      className={clsx(
                                        group.panes.length > 0 &&
                                          'border-t border-[var(--border-subtle)] pt-2.5',
                                      )}
                                    >
                                      <button
                                        type="button"
                                        data-overview-archived-toggle={group.groupKey}
                                        aria-expanded={Boolean(
                                          expandedOverviewArchived[group.groupKey],
                                        )}
                                        onClick={() =>
                                          setExpandedOverviewArchived((prev) => ({
                                            ...prev,
                                            [group.groupKey]: !prev[group.groupKey],
                                          }))
                                        }
                                        className="flex h-8 w-full items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-1)]/80 px-3 text-left text-[12px] font-medium text-[var(--text-muted)] transition-colors hover:border-[var(--border-hover)] hover:bg-[var(--bg-surface-1)] hover:text-[var(--text-secondary)]"
                                      >
                                        <span className="flex min-w-0 items-center gap-2">
                                          <ChevronRight
                                            className={clsx(
                                              'h-3.5 w-3.5 shrink-0 transition-transform duration-150',
                                              expandedOverviewArchived[group.groupKey] &&
                                                'rotate-90',
                                            )}
                                          />
                                          <Archive className="h-3.5 w-3.5 shrink-0 opacity-80" />
                                          <span className="truncate tabular-nums">
                                            {expandedOverviewArchived[group.groupKey]
                                              ? t('archive.overviewCollapseArchived', {
                                                  count: group.archivedPanes.length,
                                                })
                                              : t('archive.overviewExpandArchived', {
                                                  count: group.archivedPanes.length,
                                                })}
                                          </span>
                                        </span>
                                      </button>

                                      <AnimatePresence initial={false}>
                                        {expandedOverviewArchived[group.groupKey] && (
                                          <motion.div
                                            key={`archived-body-${group.groupKey}`}
                                            initial={{ height: 0, opacity: 0 }}
                                            animate={{ height: 'auto', opacity: 1 }}
                                            exit={{ height: 0, opacity: 0 }}
                                            transition={{ duration: 0.18, ease: 'easeOut' }}
                                            className="overflow-hidden"
                                          >
                                            <div className="mt-3 grid grid-cols-1 gap-3.5 lg:grid-cols-2">
                                              {group.archivedPanes.map((pane) => (
                                                <OverviewPaneCard
                                                  key={pane.key}
                                                  pane={pane}
                                                  now={now}
                                                  multiHost={multiHost}
                                                  variant="default"
                                                  showWindowName
                                                  mutedArchived
                                                  onSelect={onSelectPane}
                                                  onRestoreArchived={
                                                    onSetPaneArchived
                                                      ? (key) => onSetPaneArchived(key, false)
                                                      : undefined
                                                  }
                                                />
                                              ))}
                                            </div>
                                          </motion.div>
                                        )}
                                      </AnimatePresence>
                                    </div>
                                  )}
                                </div>
                              </motion.div>
                            )}
                          </AnimatePresence>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>
            </div>
          </div>

          {/* Sleek Vertical Resize + Collapse Splitter for Right Quick-Jump TOC (hidden on < xl) */}
          <div
            data-resize-right-toc="true"
            role="separator"
            aria-orientation="vertical"
            aria-label={t('overview.tocResizeAria')}
            aria-valuenow={tocCollapsed ? 0 : tocWidth}
            aria-valuemin={TOC_MIN_WIDTH}
            aria-valuemax={TOC_MAX_WIDTH}
            onPointerDown={handleTocResizeStart}
            onDoubleClick={() => {
              if (!tocCollapsed) setTocWidth(TOC_DEFAULT_WIDTH);
            }}
            title={tocCollapsed ? t('overview.tocExpand') : t('overview.tocResizeTitle')}
            className={clsx(
              'group/splitter relative hidden w-5 shrink-0 select-none items-center justify-center xl:flex',
              tocCollapsed ? 'cursor-default' : 'cursor-col-resize',
            )}
          >
            <div
              aria-hidden="true"
              className={clsx(
                'pointer-events-none h-full w-[2px] rounded-full transition-colors duration-150',
                isResizingToc
                  ? 'bg-[var(--color-accent)]'
                  : tocCollapsed
                    ? 'bg-[var(--border-subtle)]/75 group-hover/splitter:bg-[var(--color-accent)]/70'
                    : 'bg-[var(--border-subtle)]/55 group-hover/splitter:bg-[var(--color-accent)]/80',
              )}
            />
            <button
              type="button"
              data-toggle-right-toc="true"
              onDoubleClick={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                if (suppressTocToggleClickRef.current) {
                  suppressTocToggleClickRef.current = false;
                  return;
                }
                setTocCollapsed((prev) => !prev);
              }}
              aria-expanded={!tocCollapsed}
              aria-label={tocCollapsed ? t('overview.tocExpand') : t('overview.tocCollapse')}
              title={tocCollapsed ? t('overview.tocExpand') : t('overview.tocCollapse')}
              className="absolute top-1/2 left-1/2 z-10 flex h-11 w-[18px] -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border border-[var(--border-panel)] bg-[var(--bg-surface-1)] text-[var(--text-muted)] shadow-xs transition-all duration-150 hover:border-[var(--color-accent)] hover:bg-[var(--bg-surface-2)] hover:text-[var(--color-accent)] active:scale-[0.94]"
            >
              {tocCollapsed ? (
                <ChevronLeft className="h-3.5 w-3.5" strokeWidth={2} />
              ) : (
                <ChevronRight className="h-3.5 w-3.5" strokeWidth={2} />
              )}
            </button>
          </div>

          {/* Right-Side Sticky Quick-Jump Outline Menu (hidden on < xl) */}
          <AnimatePresence initial={false}>
            {!tocCollapsed && (
              <motion.aside
                key="overview-toc-panel"
                data-overview-toc="true"
                aria-label={t('overview.tocAria')}
                initial={{ width: 0, opacity: 0 }}
                animate={{ width: tocWidth, opacity: 1 }}
                exit={{ width: 0, opacity: 0 }}
                transition={
                  isResizingToc
                    ? { duration: 0 }
                    : { duration: 0.2, ease: [0.22, 1, 0.36, 1] }
                }
                className="am-panel hidden shrink-0 flex-col overflow-hidden xl:flex"
              >
                {/* TOC Header Strip */}
                <div className="flex h-9 shrink-0 items-center justify-between gap-1.5 border-b border-[var(--border-subtle)] bg-[var(--bg-header-strip)] px-2.5">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <Compass className="h-3.5 w-3.5 shrink-0 text-[var(--color-accent)]" strokeWidth={1.8} />
                    <span className="truncate text-[12px] font-semibold tracking-wide text-[var(--text-primary)]">
                      {t('overview.tocTitle')}
                    </span>
                  </div>
                  <span className="shrink-0 rounded-full bg-[var(--bg-surface-2)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--text-muted)] tabular-nums">
                    {t('overview.tocSessionsBadge', { count: sessionGroups.length })}
                  </span>
                </div>

            {/* Group 1: Status Sections */}
            <div className="shrink-0 border-b border-[var(--border-subtle)] px-2 py-2">
              <div className="mb-1 px-1.5 text-[10.5px] font-semibold tracking-wide text-[var(--text-muted)]">
                {t('overview.tocStatusSections')}
              </div>
              <nav className="space-y-0.5" aria-label={t('overview.tocStatusNavAria')}>
                {tocStatusItems.map((item) => {
                  const disabled = item.count === 0;
                  const isActive = activeTocId === `section:${item.id}`;
                  const isSessionChildActive =
                    item.id === 'sessions' && Boolean(activeTocId?.startsWith('session:'));

                  return (
                    <button
                      key={item.id}
                      type="button"
                      disabled={disabled}
                      onClick={() => jumpToSection(item.id)}
                      data-toc-section={item.id}
                      className={clsx(
                        'flex h-7 w-full items-center justify-between gap-2 rounded-md border px-2 text-left text-[12px] transition-all duration-150',
                        disabled
                          ? 'border-transparent text-[var(--text-disabled)] opacity-50'
                          : isActive
                            ? 'border-[var(--border-accent)] bg-[var(--bg-accent-tint)] font-semibold text-[var(--text-primary)] active:scale-[0.97]'
                            : isSessionChildActive
                              ? 'border-transparent bg-[var(--bg-hover)]/60 font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] active:scale-[0.97]'
                              : 'border-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] active:scale-[0.97]',
                      )}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <span className={clsx('h-2 w-2 shrink-0 rounded-full', item.dotClass)} />
                        <span className="truncate">{item.label}</span>
                      </span>
                      <span className="shrink-0 rounded bg-[var(--bg-surface-2)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-muted)] tabular-nums">
                        {item.count}
                      </span>
                    </button>
                  );
                })}
              </nav>
            </div>

            {/* Group 2: Sessions Directory */}
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
              <div className="flex shrink-0 items-center justify-between px-3.5 pt-2.5 pb-1">
                <span className="text-[10.5px] font-semibold tracking-wide text-[var(--text-muted)]">
                  {t('overview.tocSessionDirectory')}
                </span>
                <span className="text-[10.5px] text-[var(--text-muted)] tabular-nums">
                  {sessionGroups.length}
                </span>
              </div>

              <nav
                className="min-h-0 flex-1 space-y-0.5 overflow-y-auto px-2 pb-2"
                aria-label={t('overview.tocSessionNavAria')}
              >
                {sessionGroups.map((group, index) => {
                  const isCollapsed = Boolean(collapsedSessions[group.groupKey]);
                  const isActive = activeTocId === `session:${group.groupKey}`;
                  const prevGroup = index > 0 ? sessionGroups[index - 1] : null;
                  const showHostSubLabel =
                    hasMultipleHostsInScope && (!prevGroup || prevGroup.hostId !== group.hostId);

                  return (
                    <div key={group.groupKey}>
                      {showHostSubLabel && (
                        <div
                          className={clsx(
                            'flex items-center gap-1.5 px-1.5 pb-1 text-[10px] font-semibold text-[var(--text-muted)]',
                            index > 0 ? 'pt-2' : 'pt-0.5',
                          )}
                        >
                          <Server className="h-2.5 w-2.5 shrink-0" />
                          <span className="truncate">{group.hostName}</span>
                        </div>
                      )}

                      <button
                        type="button"
                        onClick={() => jumpToSession(group.groupKey)}
                        data-toc-session={group.groupKey}
                        title={t('overview.tocSessionTip', {
                          hostPart: multiHost ? `${group.hostName} · ` : '',
                          name: group.sessionName,
                          count: group.panes.length,
                          collapsedPart: isCollapsed ? t('overview.tocSessionCollapsedTip') : '',
                        })}
                        className={clsx(
                          'flex h-7 w-full items-center justify-between gap-1.5 rounded-md border px-2 text-left transition-all duration-150 active:scale-[0.97]',
                          isActive
                            ? 'border-[var(--border-accent)] bg-[var(--bg-accent-tint)] font-semibold text-[var(--text-primary)]'
                            : 'border-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
                        )}
                      >
                        <span className="flex min-w-0 items-center gap-1.5">
                          <ChevronDown
                            className={clsx(
                              'h-3 w-3 shrink-0 transition-transform duration-200',
                              isCollapsed
                                ? '-rotate-90 text-[var(--text-muted)]'
                                : 'text-[var(--text-disabled)]',
                            )}
                            aria-hidden="true"
                          />
                          <span
                            className={clsx(
                              'truncate font-mono-code text-[12px]',
                              isCollapsed && !isActive && 'text-[var(--text-muted)]',
                            )}
                          >
                            {group.sessionName}
                          </span>
                        </span>

                        <span className="flex shrink-0 items-center gap-1 tabular-nums">
                          {group.attentionCount > 0 && (
                            <span
                              className="h-1.5 w-1.5 rounded-full bg-[var(--color-attention)]"
                              title={t('overview.badgeAttention', { count: group.attentionCount })}
                            />
                          )}
                          {group.unreadCount > 0 && (
                            <span
                              className="h-1.5 w-1.5 rounded-full bg-[var(--color-completed)]"
                              title={t('overview.badgeUnread', { count: group.unreadCount })}
                            />
                          )}
                          {group.runningCount > 0 && (
                            <span
                              className="h-1.5 w-1.5 rounded-full bg-[var(--color-running)]"
                              title={t('overview.badgeRunning', { count: group.runningCount })}
                            />
                          )}
                          {group.monitoringCount > 0 && (
                            <span
                              className="h-1.5 w-1.5 rounded-full bg-[var(--color-monitoring)]"
                              title={t('overview.badgeMonitoring', { count: group.monitoringCount })}
                            />
                          )}
                          <span className="rounded bg-[var(--bg-surface-2)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-muted)]">
                            {group.panes.length}
                          </span>
                        </span>
                      </button>
                    </div>
                  );
                })}
              </nav>
            </div>

            {/* TOC Footer Strip */}
            <div className="flex shrink-0 items-center justify-between gap-1.5 border-t border-[var(--border-subtle)] bg-[var(--bg-header-strip)] px-2 py-2">
              <button
                type="button"
                onClick={allSessionsCollapsed ? expandAllSessions : collapseAllSessions}
                data-overview-action="toc-toggle-all"
                className="inline-flex h-7 min-w-0 flex-1 items-center justify-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface-1)] px-1.5 text-[11px] font-medium whitespace-nowrap text-[var(--text-secondary)] transition-all duration-150 hover:border-[var(--border-hover)] hover:text-[var(--text-primary)] active:scale-[0.97]"
                title={allSessionsCollapsed ? t('sidebar.expandAllSessions') : t('sidebar.collapseAllSessions')}
              >
                {allSessionsCollapsed ? (
                  <>
                    <ChevronsUpDown className="h-3 w-3 shrink-0" />
                    <span className="truncate">{t('sidebar.expandAll')}</span>
                  </>
                ) : (
                  <>
                    <ChevronsDownUp className="h-3 w-3 shrink-0" />
                    <span className="truncate">{t('sidebar.collapseAll')}</span>
                  </>
                )}
              </button>

              <button
                type="button"
                onClick={scrollToTop}
                data-overview-action="scroll-top"
                className="inline-flex h-7 min-w-0 flex-1 items-center justify-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface-1)] px-1.5 text-[11px] font-medium whitespace-nowrap text-[var(--text-secondary)] transition-all duration-150 hover:border-[var(--border-hover)] hover:text-[var(--text-primary)] active:scale-[0.97]"
                title={t('overview.scrollTopTitle')}
              >
                <ArrowUp className="h-3 w-3 shrink-0" />
                <span className="truncate">{t('overview.scrollTop')}</span>
              </button>
            </div>
              </motion.aside>
            )}
          </AnimatePresence>
        </div>
      )}
    </main>
  );
}
