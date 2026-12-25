import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion } from 'framer-motion';
import clsx from 'clsx';
import {
  AppWindow,
  Archive,
  ArchiveRestore,
  Check,
  CheckCheck,
  CheckCircle2,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  CircleDot,
  Edit3,
  GripVertical,
  History,
  LayoutGrid,
  MessageSquare,
  MessagesSquare,
  MoreVertical,
  Pin,
  Plus,
  Search,
  Server,
  Settings,
  Sparkles,
  Terminal,
  X,
} from 'lucide-react';
import {
  ANTIGRAVITY_APP_SESSION_ID,
  ANTIGRAVITY_APP_SESSION_NAME,
  DEFAULT_CONVERSATION_RETENTION_DAYS,
  KITTY_SESSION_ID,
  STANDALONE_SESSION_ID,
  isPersistentConversationSource,
  isVirtualSessionId,
  renameSessionInOrder,
  reorderSessionNames,
  sortSessionsByOrder,
  wouldSessionReorderChange,
  type ArchiveStaleRequest,
  type AttentionBucket,
  type AttentionItem,
  type HostTree,
  type MovePaneRequest,
  type PaneInfo,
  type PaneSourceKind,
  type SessionDropPosition,
  type SessionOrderMap,
  type TmuxSessionTree,
} from '@agent-monitor/shared';
import {
  formatRelativeTime,
  getPaneDisplayTitle,
  matchesPaneSearch,
} from '../utils/format';
import { useI18n } from '../hooks/useI18n';
import { localizeHostName, localizeServerText, localizeWindowName, type Locale } from '../i18n';
import type { SelectedHostScope } from './TopBar';
import {
  AgentBadge,
  GoalProgressChip,
  GoalProgressCompact,
  HostStatusDot,
  StatusLamp,
} from './StatusPrimitives';

export interface PriorityQueueProps {
  items: AttentionItem[];
  activeRunningPanes?: PaneInfo[];
  recentCompletedPanes?: PaneInfo[];
  selectedPaneKey: string | null;
  showHostTag: boolean;
  onSelectPane: (paneKey: string) => void;
  onToggleRead: (paneKey: string, unread: boolean) => void;
  onTogglePin: (paneKey: string, pinned: boolean) => void;
  onMarkAllRead: () => void;
  hasUnread: boolean;
  compact?: boolean;
  narrow?: boolean;
}

type QueueTabKey = 'attention' | 'active' | 'recent';

export type ArchiveViewFilter = 'active' | 'all' | 'archived';

type VirtualGroupKind = 'feishu' | 'kitty' | 'standalone' | 'antigravity_app';
type SpecialConversationGroupKind = 'antigravity-app' | 'feishu-agent';

const PANE_MOVE_DRAG_MIME = 'application/x-am-pane-move';

interface PaneMoveDragPayload {
  paneKey: string;
  hostId: string;
  sessionName: string;
  windowId: string;
  tmuxSocket?: string;
}

interface ActivePaneDropTarget {
  kind: 'window' | 'session';
  key: string;
  hostId: string;
  sessionName: string;
  windowId?: string;
}

const NON_TMUX_DROP_SESSION_NAMES: ReadonlySet<string> = new Set([
  ANTIGRAVITY_APP_SESSION_NAME,
  'feishu-agent',
  'kitty',
  'kitty-native',
  'standalone',
  'standalone-agents',
]);

function isDualMonitoringUnread(pane: PaneInfo): boolean {
  return (
    pane.status !== 'running' &&
    pane.status !== 'needs_attention' &&
    Boolean(pane.unread) &&
    Boolean(pane.monitoringReplyUnread) &&
    (pane.status === 'monitoring' || Boolean(pane.goalProgress?.active))
  );
}

function getSpecialConversationGroupKind(
  session: Pick<TmuxSessionTree, 'sessionId' | 'sessionName' | 'windows'> & {
    drawerArchivedPanes?: PaneInfo[];
  },
): SpecialConversationGroupKind | null {
  if (
    session.sessionName === ANTIGRAVITY_APP_SESSION_NAME ||
    session.sessionId === ANTIGRAVITY_APP_SESSION_ID
  ) {
    return 'antigravity-app';
  }
  if (session.sessionName === 'feishu-agent' || session.sessionId === '$feishu-agent') {
    return 'feishu-agent';
  }
  const panes = [
    ...session.windows.flatMap((w) => w.panes),
    ...(session.drawerArchivedPanes ?? []),
  ];
  if (
    panes.length > 0 &&
    panes.every((p) => p.sourceKind === 'antigravity_app' || p.sourceKind === 'feishu')
  ) {
    if (panes.every((p) => p.sourceKind === 'antigravity_app')) return 'antigravity-app';
    if (panes.every((p) => p.sourceKind === 'feishu')) return 'feishu-agent';
    return panes[0].sourceKind === 'antigravity_app' ? 'antigravity-app' : 'feishu-agent';
  }
  return null;
}

function isConversationGroupSession(
  session: Pick<TmuxSessionTree, 'sessionId' | 'sessionName' | 'windows'> & {
    drawerArchivedPanes?: PaneInfo[];
  },
): boolean {
  return getSpecialConversationGroupKind(session) !== null;
}

function getPinnedConversationRank(
  session: Pick<TmuxSessionTree, 'sessionId' | 'sessionName' | 'windows'>,
): number | null {
  const kind = getSpecialConversationGroupKind(session);
  if (kind === 'antigravity-app') return 0;
  if (kind === 'feishu-agent') return 1;
  return null;
}

function isMovableTmuxPane(pane: PaneInfo): boolean {
  if (pane.archived) return false;
  if ((pane.sourceKind ?? 'tmux') !== 'tmux') return false;
  if (isVirtualSessionId(pane.sessionId)) return false;
  if (NON_TMUX_DROP_SESSION_NAMES.has(pane.sessionName)) return false;
  if (
    pane.paneId.startsWith('feishu:') ||
    pane.paneId.startsWith('agyapp:') ||
    pane.paneId.startsWith('kitty:') ||
    pane.paneId.startsWith('standalone:')
  ) {
    return false;
  }
  return true;
}

function isValidTmuxDropSession(
  session: Pick<TmuxSessionTree, 'sessionId' | 'sessionName' | 'windows'>,
): boolean {
  if (isVirtualSessionId(session.sessionId)) return false;
  if (isConversationGroupSession(session)) return false;
  if (NON_TMUX_DROP_SESSION_NAMES.has(session.sessionName)) return false;
  const panes = session.windows.flatMap((w) => w.panes);
  if (panes.length > 0 && panes.some((p) => (p.sourceKind ?? 'tmux') !== 'tmux')) {
    return false;
  }
  return true;
}

function sameTmuxSocket(a?: string, b?: string): boolean {
  return (a ?? '') === (b ?? '');
}

function readPaneDragPayload(dt: DataTransfer | null | undefined): PaneMoveDragPayload | null {
  if (!dt) return null;
  try {
    const raw = dt.getData(PANE_MOVE_DRAG_MIME);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PaneMoveDragPayload>;
    if (
      parsed &&
      typeof parsed.paneKey === 'string' &&
      parsed.paneKey.length > 0 &&
      typeof parsed.hostId === 'string' &&
      parsed.hostId.length > 0 &&
      typeof parsed.sessionName === 'string' &&
      parsed.sessionName.length > 0 &&
      typeof parsed.windowId === 'string' &&
      parsed.windowId.length > 0
    ) {
      return {
        paneKey: parsed.paneKey,
        hostId: parsed.hostId,
        sessionName: parsed.sessionName,
        windowId: parsed.windowId,
        ...(typeof parsed.tmuxSocket === 'string' && parsed.tmuxSocket
          ? { tmuxSocket: parsed.tmuxSocket }
          : {}),
      };
    }
  } catch {
    // ignore malformed drag payloads
  }
  return null;
}

function isPaneMoveDragEvent(
  dt: DataTransfer | null | undefined,
  activePayload: PaneMoveDragPayload | null,
): boolean {
  if (activePayload) return true;
  if (!dt?.types) return false;
  return Array.from(dt.types).includes(PANE_MOVE_DRAG_MIME);
}

function getVirtualGroupKind(sessionId: string): VirtualGroupKind | null {
  if (sessionId === '$feishu-agent') return 'feishu';
  if (sessionId === KITTY_SESSION_ID) return 'kitty';
  if (sessionId === STANDALONE_SESSION_ID) return 'standalone';
  if (sessionId === ANTIGRAVITY_APP_SESSION_ID) return 'antigravity_app';
  return null;
}

function getPersistentGroupSourceKind(sessionId: string): PaneSourceKind | null {
  if (sessionId === '$feishu-agent') return 'feishu';
  if (sessionId === ANTIGRAVITY_APP_SESSION_ID) return 'antigravity_app';
  return null;
}

function getPaneRecencyTs(pane: PaneInfo): number {
  return Math.max(
    pane.lastCompletedAt ?? 0,
    pane.latestReply?.capturedAt ?? 0,
    pane.lastActivityAt ?? 0,
    pane.lastPromptAt ?? 0,
  );
}

function isLiveConversationPane(pane: PaneInfo): boolean {
  return (
    pane.status === 'running' ||
    pane.status === 'needs_attention' ||
    pane.status === 'monitoring' ||
    Boolean(pane.goalProgress?.active)
  );
}

export function ArchiveFilterPills({
  trees,
  onlyAgents,
  filter,
  onChange,
  className,
}: {
  trees: HostTree[];
  onlyAgents: boolean;
  filter: ArchiveViewFilter;
  onChange: (next: ArchiveViewFilter) => void;
  className?: string;
}) {
  const { t } = useI18n();
  const { showFilter, archivedCount } = useMemo(() => {
    let hasPersistentOrArchived = false;
    let archived = 0;
    for (const ht of trees) {
      for (const s of ht.sessions) {
        if (getPersistentGroupSourceKind(s.sessionId) !== null) {
          hasPersistentOrArchived = true;
        }
        for (const w of s.windows) {
          for (const p of w.panes) {
            if (isPersistentConversationSource(p.sourceKind)) {
              hasPersistentOrArchived = true;
            }
            if (p.archived) {
              hasPersistentOrArchived = true;
              if (!onlyAgents || p.isAgent) {
                archived += 1;
              }
            }
          }
        }
      }
    }
    return { showFilter: hasPersistentOrArchived, archivedCount: archived };
  }, [onlyAgents, trees]);

  if (!showFilter) return null;

  const pills: Array<{ id: ArchiveViewFilter; label: string }> = [
    { id: 'active', label: t('archive.filterActive') },
    { id: 'all', label: t('archive.filterAll') },
    {
      id: 'archived',
      label:
        archivedCount > 0
          ? t('archive.filterArchived', { count: archivedCount })
          : t('archive.filterArchivedShort'),
    },
  ];

  return (
    <div
      data-archive-filter-bar="true"
      role="tablist"
      aria-label={t('archive.filterAria')}
      className={clsx(
        'flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-0.5',
        className,
      )}
    >
      {pills.map((pill) => {
        const active = filter === pill.id;
        return (
          <button
            key={pill.id}
            type="button"
            role="tab"
            aria-selected={active}
            data-archive-filter={pill.id}
            onClick={() => onChange(pill.id)}
            className={clsx(
              'flex h-6 min-w-0 flex-1 items-center justify-center rounded-[4px] px-1.5 text-[11px] whitespace-nowrap transition-colors tabular-nums',
              active
                ? 'border border-[var(--border-hover)] bg-[var(--bg-surface-1)] font-semibold text-[var(--text-primary)] shadow-xs'
                : 'border border-transparent font-medium text-[var(--text-muted)] hover:text-[var(--text-secondary)]',
            )}
          >
            <span className="truncate">{pill.label}</span>
          </button>
        );
      })}
    </div>
  );
}

function PaneSourceTag({ pane }: { pane: PaneInfo }) {
  const { t } = useI18n();
  if (pane.sourceKind === 'kitty') {
    return (
      <span
        data-source-tag="kitty"
        className="inline-flex shrink-0 items-center gap-0.5 rounded border border-[var(--border-running)]/45 bg-[var(--bg-running-tint)]/80 px-1 py-[1px] text-[10px] font-semibold leading-none text-[var(--color-cyan)]"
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
        className="inline-flex max-w-[116px] shrink-0 items-center gap-0.5 truncate rounded border border-[var(--border-hover)]/75 bg-[var(--bg-surface-2)] px-1 py-[1px] text-[10px] font-medium leading-none text-[var(--text-secondary)]"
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
        className="inline-flex shrink-0 items-center gap-0.5 rounded border border-[var(--border-accent)]/35 bg-[var(--bg-accent-tint)] px-1 py-[1px] text-[10px] font-semibold leading-none text-[var(--color-accent)]"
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
        className="inline-flex shrink-0 items-center gap-0.5 rounded border border-[var(--border-monitoring)]/45 bg-[var(--bg-monitoring-tint)]/80 px-1 py-[1px] text-[10px] font-semibold leading-none text-[var(--color-monitoring)]"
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

function resolveQueueBody(
  pane: PaneInfo,
  locale: Locale,
  thinkingFallback: string,
  bucket?: AttentionBucket,
): {
  kind: 'reply' | 'progress' | 'attention';
  text: string;
} | null {
  const hasReplyForLatest = pane.hasReplyForLatestPrompt !== false;
  const replyPreview = pane.latestReply?.preview?.trim() || '';
  const promptHint = pane.latestReply?.promptHint?.trim() || '';
  const isAttention = bucket === 'needs_attention' || pane.status === 'needs_attention';
  const isActive =
    pane.status === 'running' ||
    pane.status === 'monitoring' ||
    Boolean(pane.goalProgress?.active) ||
    isAttention;

  // When there is no reply to the latest question yet, never leak a stale previous reply
  if (!hasReplyForLatest) {
    const liveText =
      localizeServerText(
        pane.currentProgress?.trim() ||
          pane.goalProgress?.currentStep?.trim() ||
          pane.goalProgress?.phaseLabel?.trim() ||
          pane.statusReason?.trim(),
        locale,
      ) || thinkingFallback;
    return { kind: 'progress', text: liveText };
  }

  if (replyPreview) {
    if (isAttention) {
      return { kind: 'attention', text: localizeServerText(promptHint || replyPreview, locale) };
    }
    return { kind: 'reply', text: localizeServerText(replyPreview, locale) };
  }

  if (isAttention && promptHint) {
    return { kind: 'attention', text: localizeServerText(promptHint, locale) };
  }

  const fallbackText =
    localizeServerText(
      pane.currentProgress?.trim() ||
        pane.goalProgress?.currentStep?.trim() ||
        pane.goalProgress?.phaseLabel?.trim() ||
        pane.statusReason?.trim(),
      locale,
    ) || (isActive ? thinkingFallback : null);

  if (!fallbackText) return null;
  return { kind: 'progress', text: fallbackText };
}

function QueuePaneContext({
  pane,
  bucket,
  indentClass,
}: {
  pane: PaneInfo;
  bucket?: AttentionBucket;
  indentClass: string;
}) {
  const { locale, t } = useI18n();
  const latestPrompt = pane.latestPrompt?.trim() || null;
  const body = resolveQueueBody(pane, locale, t('queue.thinkingFallback'), bucket);
  const isAttentionTone = bucket === 'needs_attention' || pane.status === 'needs_attention';
  const isMonitoringTone =
    !isAttentionTone &&
    (bucket === 'monitoring' || pane.status === 'monitoring' || Boolean(pane.goalProgress?.active));
  const isRunningTone =
    !isAttentionTone && !isMonitoringTone && (bucket === 'running' || pane.status === 'running');

  return (
    <>
      {latestPrompt && (
        <div
          className={clsx('mt-1 flex min-w-0 items-center gap-1.5', indentClass)}
          title={latestPrompt}
          data-pane-prompt="true"
        >
          <span className="inline-flex shrink-0 items-center rounded border border-[var(--border-accent)]/45 bg-[var(--bg-accent-tint)]/75 px-1 py-[1px] text-[10px] font-semibold leading-none text-[var(--color-accent)]">
            {t('queue.promptBadge')}
          </span>
          <span className="min-w-0 flex-1 truncate text-[11.5px] leading-snug font-medium text-[var(--text-primary)]/90">
            {latestPrompt}
          </span>
        </div>
      )}

      {body && (
        <p
          data-pane-body-kind={body.kind}
          className={clsx(
            'mt-1 line-clamp-2 text-[12px] leading-[1.42]',
            indentClass,
            body.kind === 'attention'
              ? 'text-[var(--color-attention)]'
              : body.kind === 'progress'
                ? 'text-[var(--text-muted)]'
                : 'text-[var(--text-secondary)]',
          )}
        >
          {body.kind === 'progress' && (
            <span
              className={clsx(
                'mr-1.5 inline-block rounded border px-1 py-[1px] align-[1px] text-[10px] font-semibold leading-[1.15]',
                isAttentionTone
                  ? 'border-[var(--border-attention)] bg-[var(--bg-attention-tint)] text-[var(--color-attention)]'
                  : isMonitoringTone
                    ? 'border-[var(--border-monitoring)] bg-[var(--bg-monitoring-tint)] text-[var(--color-monitoring)]'
                    : isRunningTone
                      ? 'border-[var(--border-running)] bg-[var(--bg-running-tint)] text-[var(--color-running)]'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-surface-2)] text-[var(--text-muted)]',
              )}
            >
              {t('queue.progressBadge')}
            </span>
          )}
          {body.text}
        </p>
      )}
    </>
  );
}

export function PriorityQueueSection({
  items,
  activeRunningPanes = [],
  recentCompletedPanes = [],
  selectedPaneKey,
  showHostTag,
  onSelectPane,
  onToggleRead,
  onTogglePin,
  onMarkAllRead,
  hasUnread,
  compact = false,
  narrow = false,
}: PriorityQueueProps) {
  const { locale, t } = useI18n();
  const [activeTab, setActiveTab] = useState<QueueTabKey>('attention');

  // Tab 1 ("待看"): strictly items needing attention, unread completed (incl. monitoringReplyUnread), or pinned
  const reviewItems = useMemo(
    () =>
      items.filter(
        (item) =>
          item.bucket === 'needs_attention' ||
          item.bucket === 'unread_completed' ||
          item.bucket === 'pinned',
      ),
    [items],
  );

  // Tab 2 ("运行中"): all non-archived running / monitoring / Goal / Swarm / scheduled panes
  const visibleActiveRunningPanes = useMemo(
    () =>
      activeRunningPanes.filter(
        (p) =>
          !p.archived &&
          (p.status === 'running' || p.status === 'monitoring' || Boolean(p.goalProgress?.active)),
      ),
    [activeRunningPanes],
  );
  const hasRunningInActiveTab = visibleActiveRunningPanes.some((p) => p.status === 'running');

  // Tab 3 ("最近完成"): strictly exclude active/running/monitoring/Goal-active panes
  const visibleRecentCompletedPanes = useMemo(
    () =>
      recentCompletedPanes.filter(
        (p) =>
          p.status !== 'running' &&
          p.status !== 'monitoring' &&
          !p.goalProgress?.active &&
          p.status !== 'needs_attention' &&
          p.status !== 'error',
      ),
    [recentCompletedPanes],
  );

  // Periodic tick to keep relative timestamps fresh
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 5000);
    return () => window.clearInterval(id);
  }, []);

  return (
    <section className="flex max-h-full min-h-0 flex-col">
      <div className="flex h-9 shrink-0 items-center justify-between gap-1 border-b border-[var(--border-subtle)] bg-[var(--bg-header-strip)] px-2">
        {/* Compact 3-Tab Segmented Switcher */}
        <div
          role="tablist"
          aria-label={t('queue.tablistAria')}
          style={{ scrollbarWidth: 'none' }}
          className="inline-flex h-7 min-w-0 items-center gap-0.5 overflow-x-auto rounded-md border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-0.5"
        >
          <button
            type="button"
            role="tab"
            data-queue-tab="attention"
            aria-selected={activeTab === 'attention'}
            onClick={() => setActiveTab('attention')}
            className={clsx(
              'relative inline-flex h-[22px] shrink-0 items-center rounded-[4px] whitespace-nowrap transition-colors active:scale-[0.97]',
              narrow ? 'px-1 text-[11px]' : 'px-1.5 text-[11.5px]',
              activeTab === 'attention'
                ? 'font-semibold text-[var(--text-primary)]'
                : 'font-medium text-[var(--text-muted)] hover:text-[var(--text-secondary)]',
            )}
          >
            {activeTab === 'attention' && (
              <motion.span
                layoutId="am-queue-tab-pill"
                transition={{ type: 'spring', stiffness: 520, damping: 38 }}
                className="absolute inset-0 rounded-[4px] border border-[var(--border-hover)] bg-[var(--bg-surface-1)] shadow-[var(--shadow-card)]"
              />
            )}
            <span className={clsx('relative z-10 inline-flex items-center', narrow ? 'gap-0.5' : 'gap-1')}>
              <span
                className={clsx(
                  'h-1.5 w-1.5 shrink-0 rounded-full',
                  reviewItems.length > 0 ? 'bg-[var(--color-attention)]' : 'bg-[var(--text-disabled)]',
                )}
              />
              <span>{t('queue.tabAttention')}</span>
              <span
                className={clsx(
                  'rounded-full px-1 py-[1px] text-[10px] leading-none font-semibold tabular-nums',
                  reviewItems.length > 0
                    ? 'bg-[var(--bg-accent-tint)] text-[var(--color-accent)]'
                    : 'bg-[var(--bg-surface-2)] text-[var(--text-muted)]',
                )}
              >
                {reviewItems.length}
              </span>
            </span>
          </button>

          <button
            type="button"
            role="tab"
            data-queue-tab="active"
            aria-selected={activeTab === 'active'}
            title={t('queue.activeTabTitle')}
            onClick={() => setActiveTab('active')}
            className={clsx(
              'relative inline-flex h-[22px] shrink-0 items-center rounded-[4px] whitespace-nowrap transition-colors active:scale-[0.97]',
              narrow ? 'px-1 text-[11px]' : 'px-1.5 text-[11.5px]',
              activeTab === 'active'
                ? 'font-semibold text-[var(--text-primary)]'
                : 'font-medium text-[var(--text-muted)] hover:text-[var(--text-secondary)]',
            )}
          >
            {activeTab === 'active' && (
              <motion.span
                layoutId="am-queue-tab-pill"
                transition={{ type: 'spring', stiffness: 520, damping: 38 }}
                className="absolute inset-0 rounded-[4px] border border-[var(--border-hover)] bg-[var(--bg-surface-1)] shadow-[var(--shadow-card)]"
              />
            )}
            <span className={clsx('relative z-10 inline-flex items-center', narrow ? 'gap-0.5' : 'gap-1')}>
              <span
                className={clsx(
                  'h-1.5 w-1.5 shrink-0 rounded-full',
                  hasRunningInActiveTab
                    ? 'bg-[var(--color-running)]'
                    : visibleActiveRunningPanes.length > 0
                      ? 'bg-[var(--color-monitoring)]'
                      : 'bg-[var(--text-disabled)]',
                )}
              />
              <span>{t('queue.activeTab')}</span>
              <span
                className={clsx(
                  'rounded-full px-1 py-[1px] text-[10px] leading-none font-semibold tabular-nums',
                  visibleActiveRunningPanes.length > 0
                    ? activeTab === 'active'
                      ? hasRunningInActiveTab
                        ? 'bg-[var(--bg-running-tint)] text-[var(--color-running)]'
                        : 'bg-[var(--bg-monitoring-tint)] text-[var(--color-monitoring)]'
                      : 'bg-[var(--bg-surface-2)] text-[var(--text-secondary)]'
                    : 'bg-[var(--bg-surface-2)] text-[var(--text-muted)]',
                )}
              >
                {visibleActiveRunningPanes.length}
              </span>
            </span>
          </button>

          <button
            type="button"
            role="tab"
            data-queue-tab="recent"
            aria-selected={activeTab === 'recent'}
            onClick={() => setActiveTab('recent')}
            className={clsx(
              'relative inline-flex h-[22px] shrink-0 items-center rounded-[4px] whitespace-nowrap transition-colors active:scale-[0.97]',
              narrow ? 'px-1 text-[11px]' : 'px-1.5 text-[11.5px]',
              activeTab === 'recent'
                ? 'font-semibold text-[var(--text-primary)]'
                : 'font-medium text-[var(--text-muted)] hover:text-[var(--text-secondary)]',
            )}
          >
            {activeTab === 'recent' && (
              <motion.span
                layoutId="am-queue-tab-pill"
                transition={{ type: 'spring', stiffness: 520, damping: 38 }}
                className="absolute inset-0 rounded-[4px] border border-[var(--border-hover)] bg-[var(--bg-surface-1)] shadow-[var(--shadow-card)]"
              />
            )}
            <span className={clsx('relative z-10 inline-flex items-center', narrow ? 'gap-0.5' : 'gap-1')}>
              <History
                className={clsx(
                  'h-2.5 w-2.5 shrink-0',
                  activeTab === 'recent'
                    ? 'text-[var(--color-completed)]'
                    : 'text-[var(--text-muted)]',
                )}
                strokeWidth={2}
              />
              <span>{t('queue.tabRecent')}</span>
              <span
                className={clsx(
                  'rounded-full px-1 py-[1px] text-[10px] leading-none font-semibold tabular-nums',
                  visibleRecentCompletedPanes.length > 0
                    ? activeTab === 'recent'
                      ? 'bg-[var(--bg-completed-tint)] text-[var(--color-completed)]'
                      : 'bg-[var(--bg-surface-2)] text-[var(--text-secondary)]'
                    : 'bg-[var(--bg-surface-2)] text-[var(--text-muted)]',
                )}
              >
                {visibleRecentCompletedPanes.length}
              </span>
            </span>
          </button>
        </div>

        {activeTab === 'attention' && hasUnread && (
          <button
            type="button"
            onClick={onMarkAllRead}
            className={clsx(
              'inline-flex h-6 shrink-0 items-center justify-center rounded text-[11px] font-medium whitespace-nowrap text-[var(--text-secondary)] transition-all hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] active:scale-[0.97]',
              narrow ? 'w-6 px-0' : 'gap-1 px-1.5',
            )}
            title={t('queue.markAllReadTitle')}
            aria-label={t('queue.markAllRead')}
          >
            <CheckCheck className="h-3.5 w-3.5 shrink-0" />
            {!narrow && <span>{t('queue.markAllRead')}</span>}
          </button>
        )}
      </div>

      <AnimatePresence mode="wait" initial={false}>
        {activeTab === 'attention' ? (
          <motion.div
            key="queue-tab-attention"
            role="tabpanel"
            initial={{ opacity: 0, y: 4 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -4 }}
            transition={{ duration: 0.14, ease: [0.22, 1, 0.36, 1] }}
            className="flex min-h-0 flex-col"
          >
            {reviewItems.length === 0 ? (
              <div className="px-3.5 py-3 text-center text-[12px] text-[var(--text-muted)]">
                {t('queue.emptyAttention')}
              </div>
            ) : (
              <div className="min-h-0 divide-y divide-[var(--border-subtle)] overflow-y-auto">
                <AnimatePresence initial={false}>
                  {reviewItems.map((item) => {
                    const { pane, bucket } = item;
                    const isSelected = selectedPaneKey === pane.key;
                    const isDualUnread = isDualMonitoringUnread(pane);
                    const title = getPaneDisplayTitle(pane, locale);
                    const timeVal =
                      pane.lastPromptAt ??
                      (bucket === 'unread_completed'
                        ? pane.lastCompletedAt ?? pane.lastActivityAt
                        : pane.lastActivityAt);

                    return (
                      <motion.div
                        key={pane.key}
                        layout="position"
                        initial={{ opacity: 0, y: -4 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={{ opacity: 0, height: 0 }}
                        transition={{ type: 'spring', stiffness: 480, damping: 36 }}
                        onClick={() => onSelectPane(pane.key)}
                        role="button"
                        tabIndex={0}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            onSelectPane(pane.key);
                          }
                        }}
                        className={clsx(
                          'group relative cursor-pointer overflow-hidden text-left transition-colors',
                          isDualUnread ? 'border-l-0 pr-3.5 pl-[17px]' : 'border-l-[3px] px-3.5',
                          compact ? 'py-2.5' : 'py-3',
                          !isDualUnread &&
                            (bucket === 'needs_attention'
                              ? 'border-l-[var(--color-attention)]'
                              : bucket === 'unread_completed'
                                ? 'border-l-[var(--color-completed)]'
                                : bucket === 'running'
                                  ? 'border-l-[var(--color-running)]'
                                  : bucket === 'monitoring'
                                    ? 'border-l-[var(--color-monitoring)]'
                                    : 'border-l-[var(--color-accent)]'),
                          isSelected
                            ? 'bg-[var(--bg-accent-tint)]'
                            : 'hover:bg-[var(--bg-hover)]',
                        )}
                      >
                        {isDualUnread && (
                          <span
                            data-dual-stripe="monitoring-completed"
                            aria-hidden="true"
                            className="pointer-events-none absolute inset-y-0 left-0 w-[3px]"
                            style={{
                              background:
                                'linear-gradient(to bottom, var(--color-completed) 0%, var(--color-completed) 50%, var(--color-monitoring) 50%, var(--color-monitoring) 100%)',
                            }}
                          />
                        )}
                        {pane.status === 'running' && (
                          <div
                            className="pointer-events-none absolute inset-x-0 bottom-0 h-[1.5px] overflow-hidden"
                            aria-hidden="true"
                          >
                            <div className="am-running-shimmer h-full w-2/5 bg-[var(--color-running)] opacity-70" />
                          </div>
                        )}
                        {/* Line 1: Status lamp + title + relative time */}
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-2">
                            <StatusLamp
                              status={pane.status}
                              unread={pane.unread}
                              pinned={pane.pinned}
                              bucket={bucket}
                              monitoringReplyUnread={pane.monitoringReplyUnread}
                            />
                            <span
                              className={clsx(
                                'truncate text-[13px] leading-snug',
                                isSelected || pane.unread || bucket === 'needs_attention'
                                  ? 'font-semibold text-[var(--text-primary)]'
                                  : 'font-medium text-[var(--text-primary)]',
                              )}
                              title={title}
                            >
                              {title}
                            </span>
                            {isDualUnread && (
                              <span
                                data-monitoring-replied-badge="true"
                                className="shrink-0 rounded border border-[var(--border-completed)] bg-[var(--bg-completed-tint)] px-1 py-[1px] text-[10px] font-semibold leading-none text-[var(--color-completed)]"
                              >
                                {t('queue.repliedBadge')}
                              </span>
                            )}
                          </div>
                          <span className="shrink-0 text-[11px] whitespace-nowrap text-[var(--text-muted)] tabular-nums">
                            {formatRelativeTime(timeVal, now, locale)}
                          </span>
                        </div>

                        {/* Optional Goal / supervisory progress bar when active or checklist exists */}
                        {pane.goalProgress &&
                          (pane.goalProgress.active || pane.goalProgress.totalSteps > 0) && (
                            <div className="mt-1.5 pl-4">
                              <GoalProgressCompact progress={pane.goalProgress} />
                            </div>
                          )}

                        {/* 1-line prompt + 2-line reply/progress */}
                        <QueuePaneContext pane={pane} bucket={bucket} indentClass="pl-4" />

                        {/* Compact metadata + hover actions */}
                        <div className="mt-1.5 flex items-center justify-between gap-2 pl-4">
                          <div className="flex min-w-0 items-center gap-1.5 tabular-nums">
                            <AgentBadge
                              kind={pane.agentKind}
                              isAgent={pane.isAgent}
                              agyVariant={pane.agyVariant}
                            />
                            <PaneSourceTag pane={pane} />
                            <span className="truncate font-mono-code text-[11px] text-[var(--text-muted)]">
                              {pane.target}
                            </span>
                            {showHostTag && (
                              <span className="truncate rounded bg-[var(--bg-surface-2)] px-1 py-0.5 text-[10px] text-[var(--text-muted)]">
                                {localizeHostName(pane.hostName, pane.hostId === 'local', locale)}
                              </span>
                            )}
                          </div>

                          {/* Quick actions: always slightly visible on mobile/touch, crisp hover on desktop */}
                          <div
                            className="flex shrink-0 items-center gap-0.5 opacity-90 sm:opacity-0 sm:group-hover:opacity-100 sm:focus-within:opacity-100"
                            onClick={(e) => e.stopPropagation()}
                          >
                            <button
                              type="button"
                              onClick={() => onToggleRead(pane.key, !pane.unread)}
                              className="flex h-6 w-6 items-center justify-center rounded text-[var(--text-muted)] hover:bg-[var(--bg-active)] hover:text-[var(--text-primary)]"
                              title={pane.unread ? t('queue.markRead') : t('queue.markUnread')}
                              aria-label={pane.unread ? t('queue.markRead') : t('queue.markUnread')}
                            >
                              {pane.unread ? (
                                <Check className="h-3.5 w-3.5 text-[var(--color-completed)]" />
                              ) : (
                                <CircleDot className="h-3 w-3" />
                              )}
                            </button>
                            <button
                              type="button"
                              onClick={() => onTogglePin(pane.key, !pane.pinned)}
                              className={clsx(
                                'flex h-6 w-6 items-center justify-center rounded hover:bg-[var(--bg-active)]',
                                pane.pinned
                                  ? 'text-[var(--color-accent)]'
                                  : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]',
                              )}
                              title={pane.pinned ? t('queue.unpin') : t('queue.pin')}
                              aria-label={pane.pinned ? t('queue.unpin') : t('queue.pin')}
                            >
                              <Pin className="h-3 w-3" />
                            </button>
                          </div>
                        </div>
                      </motion.div>
                    );
                  })}
                </AnimatePresence>
              </div>
            )}
          </motion.div>
        ) : activeTab === 'active' ? (
          <motion.div
            key="queue-tab-active"
            role="tabpanel"
            initial={{ opacity: 0, y: 4 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -4 }}
            transition={{ duration: 0.14, ease: [0.22, 1, 0.36, 1] }}
            className="flex min-h-0 flex-col"
          >
            {visibleActiveRunningPanes.length === 0 ? (
              <div className="px-3.5 py-3 text-center text-[12px] text-[var(--text-muted)]">
                {t('queue.emptyActive')}
              </div>
            ) : (
              <div className="min-h-0 divide-y divide-[var(--border-subtle)] overflow-y-auto">
                <AnimatePresence initial={false}>
                  {visibleActiveRunningPanes.map((pane) => {
                    const isSelected = selectedPaneKey === pane.key;
                    const isDualUnread = isDualMonitoringUnread(pane);
                    const isRunning = pane.status === 'running';
                    const activeBucket: AttentionBucket = isDualUnread
                      ? 'unread_completed'
                      : isRunning
                        ? 'running'
                        : 'monitoring';
                    const title = getPaneDisplayTitle(pane, locale);
                    const timeVal = pane.lastPromptAt ?? pane.lastActivityAt;

                    return (
                      <motion.div
                        key={pane.key}
                        layout="position"
                        initial={{ opacity: 0, y: -4 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={{ opacity: 0, height: 0 }}
                        transition={{ type: 'spring', stiffness: 480, damping: 36 }}
                        onClick={() => onSelectPane(pane.key)}
                        role="button"
                        tabIndex={0}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            onSelectPane(pane.key);
                          }
                        }}
                        className={clsx(
                          'group relative cursor-pointer overflow-hidden text-left transition-colors',
                          isDualUnread ? 'border-l-0 pr-3.5 pl-[17px]' : 'border-l-[3px] px-3.5',
                          compact ? 'py-2.5' : 'py-3',
                          !isDualUnread &&
                            (isRunning
                              ? 'border-l-[var(--color-running)]'
                              : 'border-l-[var(--color-monitoring)]'),
                          isSelected
                            ? 'bg-[var(--bg-accent-tint)]'
                            : 'hover:bg-[var(--bg-hover)]',
                        )}
                      >
                        {isDualUnread && (
                          <span
                            data-dual-stripe="monitoring-completed"
                            aria-hidden="true"
                            className="pointer-events-none absolute inset-y-0 left-0 w-[3px]"
                            style={{
                              background:
                                'linear-gradient(to bottom, var(--color-completed) 0%, var(--color-completed) 50%, var(--color-monitoring) 50%, var(--color-monitoring) 100%)',
                            }}
                          />
                        )}
                        {isRunning && (
                          <div
                            className="pointer-events-none absolute inset-x-0 bottom-0 h-[1.5px] overflow-hidden"
                            aria-hidden="true"
                          >
                            <div className="am-running-shimmer h-full w-2/5 bg-[var(--color-running)] opacity-70" />
                          </div>
                        )}
                        {/* Line 1: Status lamp + title + relative time */}
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-2">
                            <StatusLamp
                              status={pane.status}
                              unread={isDualUnread}
                              pinned={pane.pinned}
                              bucket={activeBucket}
                              monitoringReplyUnread={pane.monitoringReplyUnread}
                            />
                            <span
                              className={clsx(
                                'truncate text-[13px] leading-snug',
                                isSelected || isDualUnread
                                  ? 'font-semibold text-[var(--text-primary)]'
                                  : 'font-medium text-[var(--text-primary)]',
                              )}
                              title={title}
                            >
                              {title}
                            </span>
                            {isDualUnread && (
                              <span
                                data-monitoring-replied-badge="true"
                                className="shrink-0 rounded border border-[var(--border-completed)] bg-[var(--bg-completed-tint)] px-1 py-[1px] text-[10px] font-semibold leading-none text-[var(--color-completed)]"
                              >
                                {t('queue.repliedBadge')}
                              </span>
                            )}
                          </div>
                          <span className="shrink-0 text-[11px] whitespace-nowrap text-[var(--text-muted)] tabular-nums">
                            {formatRelativeTime(timeVal, now, locale)}
                          </span>
                        </div>

                        {/* Optional Goal / Swarm / Schedule progress bar */}
                        {pane.goalProgress &&
                          (pane.goalProgress.active || pane.goalProgress.totalSteps > 0) && (
                            <div className="mt-1.5 pl-4">
                              <GoalProgressCompact progress={pane.goalProgress} />
                            </div>
                          )}

                        {/* 1-line prompt + 2-line progress/reply */}
                        <QueuePaneContext pane={pane} bucket={activeBucket} indentClass="pl-4" />

                        {/* Compact metadata + hover actions */}
                        <div className="mt-1.5 flex items-center justify-between gap-2 pl-4">
                          <div className="flex min-w-0 items-center gap-1.5 tabular-nums">
                            <AgentBadge
                              kind={pane.agentKind}
                              isAgent={pane.isAgent}
                              agyVariant={pane.agyVariant}
                            />
                            <PaneSourceTag pane={pane} />
                            <span className="truncate font-mono-code text-[11px] text-[var(--text-muted)]">
                              {pane.target}
                            </span>
                            {showHostTag && (
                              <span className="truncate rounded bg-[var(--bg-surface-2)] px-1 py-0.5 text-[10px] text-[var(--text-muted)]">
                                {localizeHostName(pane.hostName, pane.hostId === 'local', locale)}
                              </span>
                            )}
                          </div>

                          <div
                            className="flex shrink-0 items-center gap-0.5 opacity-90 sm:opacity-0 sm:group-hover:opacity-100 sm:focus-within:opacity-100"
                            onClick={(e) => e.stopPropagation()}
                          >
                            <button
                              type="button"
                              onClick={() => onToggleRead(pane.key, !pane.unread)}
                              className="flex h-6 w-6 items-center justify-center rounded text-[var(--text-muted)] hover:bg-[var(--bg-active)] hover:text-[var(--text-primary)]"
                              title={pane.unread ? t('queue.markRead') : t('queue.markUnread')}
                              aria-label={pane.unread ? t('queue.markRead') : t('queue.markUnread')}
                            >
                              {pane.unread ? (
                                <Check className="h-3.5 w-3.5 text-[var(--color-completed)]" />
                              ) : (
                                <CircleDot className="h-3 w-3" />
                              )}
                            </button>
                            <button
                              type="button"
                              onClick={() => onTogglePin(pane.key, !pane.pinned)}
                              className={clsx(
                                'flex h-6 w-6 items-center justify-center rounded hover:bg-[var(--bg-active)]',
                                pane.pinned
                                  ? 'text-[var(--color-accent)]'
                                  : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]',
                              )}
                              title={pane.pinned ? t('queue.unpin') : t('queue.pin')}
                              aria-label={pane.pinned ? t('queue.unpin') : t('queue.pin')}
                            >
                              <Pin className="h-3 w-3" />
                            </button>
                          </div>
                        </div>
                      </motion.div>
                    );
                  })}
                </AnimatePresence>
              </div>
            )}
          </motion.div>
        ) : (
          <motion.div
            key="queue-tab-recent"
            role="tabpanel"
            initial={{ opacity: 0, y: 4 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -4 }}
            transition={{ duration: 0.14, ease: [0.22, 1, 0.36, 1] }}
            className="flex min-h-0 flex-col"
          >
            {visibleRecentCompletedPanes.length === 0 ? (
              <div className="px-3.5 py-3 text-center text-[12px] text-[var(--text-muted)]">
                {t('queue.emptyRecent')}
              </div>
            ) : (
              <div className="min-h-0 divide-y divide-[var(--border-subtle)] overflow-y-auto">
                <AnimatePresence initial={false}>
                  {visibleRecentCompletedPanes.map((pane) => {
                    const isSelected = selectedPaneKey === pane.key;
                    const title = getPaneDisplayTitle(pane, locale);
                    const completedAt =
                      pane.lastCompletedAt ?? pane.latestReply?.capturedAt ?? pane.lastActivityAt;

                    return (
                      <motion.div
                        key={pane.key}
                        layout="position"
                        initial={{ opacity: 0, y: -4 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={{ opacity: 0, height: 0 }}
                        transition={{ type: 'spring', stiffness: 480, damping: 36 }}
                        onClick={() => onSelectPane(pane.key)}
                        role="button"
                        tabIndex={0}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            onSelectPane(pane.key);
                          }
                        }}
                        className={clsx(
                          'group relative cursor-pointer overflow-hidden border-l-[3px] px-3.5 text-left transition-colors',
                          compact ? 'py-2.5' : 'py-3',
                          pane.unread
                            ? 'border-l-[var(--color-completed)]'
                            : 'border-l-transparent',
                          isSelected
                            ? 'bg-[var(--bg-accent-tint)]'
                            : 'hover:bg-[var(--bg-hover)]',
                        )}
                      >
                        {/* Line 1: Completion status indicator + truncated title + relative completion time */}
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-2">
                            {pane.unread ? (
                              <span
                                className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center"
                                title={t('queue.unreadReplyTitle')}
                              >
                                <span className="h-2 w-2 rounded-full bg-[var(--color-completed)]" />
                              </span>
                            ) : (
                              <span
                                className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center"
                                title={t('queue.completedTitle')}
                              >
                                <CheckCircle2
                                  className="h-3.5 w-3.5 text-[var(--color-completed)]/70"
                                  strokeWidth={1.85}
                                />
                              </span>
                            )}
                            <span
                              className={clsx(
                                'truncate text-[13px] leading-snug',
                                isSelected || pane.unread
                                  ? 'font-semibold text-[var(--text-primary)]'
                                  : 'font-medium text-[var(--text-primary)]',
                              )}
                              title={title}
                            >
                              {title}
                            </span>
                          </div>
                          <span className="shrink-0 text-[11px] whitespace-nowrap text-[var(--text-muted)] tabular-nums">
                            {formatRelativeTime(completedAt, now, locale)}
                          </span>
                        </div>

                        {pane.goalProgress && pane.goalProgress.totalSteps > 0 && (
                          <div className="mt-1.5 pl-[22px]">
                            <GoalProgressCompact progress={pane.goalProgress} />
                          </div>
                        )}

                        {/* 1-line prompt + 2-line reply/progress */}
                        <QueuePaneContext pane={pane} indentClass="pl-[22px]" />

                        {/* Compact metadata + hover actions */}
                        <div className="mt-1.5 flex items-center justify-between gap-2 pl-[22px]">
                          <div className="flex min-w-0 items-center gap-1.5 tabular-nums">
                            <AgentBadge
                              kind={pane.agentKind}
                              isAgent={pane.isAgent}
                              agyVariant={pane.agyVariant}
                            />
                            <PaneSourceTag pane={pane} />
                            <span className="truncate font-mono-code text-[11px] text-[var(--text-muted)]">
                              {pane.target}
                            </span>
                            {showHostTag && (
                              <span className="truncate rounded bg-[var(--bg-surface-2)] px-1 py-0.5 text-[10px] text-[var(--text-muted)]">
                                {localizeHostName(pane.hostName, pane.hostId === 'local', locale)}
                              </span>
                            )}
                          </div>

                          <div
                            className="flex shrink-0 items-center gap-0.5 opacity-90 sm:opacity-0 sm:group-hover:opacity-100 sm:focus-within:opacity-100"
                            onClick={(e) => e.stopPropagation()}
                          >
                            <button
                              type="button"
                              onClick={() => onToggleRead(pane.key, !pane.unread)}
                              className="flex h-6 w-6 items-center justify-center rounded text-[var(--text-muted)] hover:bg-[var(--bg-active)] hover:text-[var(--text-primary)]"
                              title={pane.unread ? t('queue.markRead') : t('queue.markUnread')}
                              aria-label={pane.unread ? t('queue.markRead') : t('queue.markUnread')}
                            >
                              {pane.unread ? (
                                <Check className="h-3.5 w-3.5 text-[var(--color-completed)]" />
                              ) : (
                                <CircleDot className="h-3 w-3" />
                              )}
                            </button>
                            <button
                              type="button"
                              onClick={() => onTogglePin(pane.key, !pane.pinned)}
                              className={clsx(
                                'flex h-6 w-6 items-center justify-center rounded hover:bg-[var(--bg-active)]',
                                pane.pinned
                                  ? 'text-[var(--color-accent)]'
                                  : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]',
                              )}
                              title={pane.pinned ? t('queue.unpin') : t('queue.pin')}
                              aria-label={pane.pinned ? t('queue.unpin') : t('queue.pin')}
                            >
                              <Pin className="h-3 w-3" />
                            </button>
                          </div>
                        </div>
                      </motion.div>
                    );
                  })}
                </AnimatePresence>
              </div>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </section>
  );
}

const SIDEBAR_COLLAPSED_STORAGE_KEY = 'am-sidebar-collapsed-sessions-v1';
const SIDEBAR_SESSION_ORDER_STORAGE_KEY = 'am-sidebar-session-order-v1';
const SIDEBAR_SESSION_ORDER_SYNC_EVENT = 'am-sidebar-session-order-sync';
const SIDEBAR_QUEUE_RATIO_STORAGE_KEY = 'am-sidebar-queue-ratio-v1';
const SIDEBAR_QUEUE_DEFAULT_RATIO = 0.38;
const SIDEBAR_QUEUE_MIN_RATIO = 0.14;
const SIDEBAR_QUEUE_MAX_RATIO = 0.78;
const SIDEBAR_QUEUE_MIN_PX = 112;
const SIDEBAR_TREE_MIN_PX = 160;
const SIDEBAR_SPLITTER_PX = 12;

function clampQueueRatio(ratio: number, asideHeight?: number): number {
  if (!Number.isFinite(ratio)) return SIDEBAR_QUEUE_DEFAULT_RATIO;
  let minR = SIDEBAR_QUEUE_MIN_RATIO;
  let maxR = SIDEBAR_QUEUE_MAX_RATIO;
  if (asideHeight && asideHeight > 0) {
    minR = Math.max(minR, SIDEBAR_QUEUE_MIN_PX / asideHeight);
    const maxByTree = (asideHeight - SIDEBAR_SPLITTER_PX - SIDEBAR_TREE_MIN_PX) / asideHeight;
    maxR = Math.min(maxR, Math.max(minR, maxByTree));
  }
  return Math.min(maxR, Math.max(minR, ratio));
}

function readStoredQueueRatio(): number {
  if (typeof window === 'undefined') return SIDEBAR_QUEUE_DEFAULT_RATIO;
  try {
    const raw = window.localStorage.getItem(SIDEBAR_QUEUE_RATIO_STORAGE_KEY);
    if (!raw) return SIDEBAR_QUEUE_DEFAULT_RATIO;
    return clampQueueRatio(Number(raw));
  } catch {
    return SIDEBAR_QUEUE_DEFAULT_RATIO;
  }
}

function readCollapsedMap(storageKey: string): Record<string, boolean> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const next: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'boolean') next[k] = v;
    }
    return next;
  } catch {
    return {};
  }
}

function usePersistedCollapsedSessions(storageKey: string) {
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>(() =>
    readCollapsedMap(storageKey),
  );

  useEffect(() => {
    try {
      window.localStorage.setItem(storageKey, JSON.stringify(collapsed));
    } catch {
      // Ignore storage quota or private mode errors
    }
  }, [collapsed, storageKey]);

  return [collapsed, setCollapsed] as const;
}

function readSessionOrderMap(storageKey: string): SessionOrderMap {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const next: SessionOrderMap = {};
    for (const [hostId, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (Array.isArray(value)) {
        const names = value.filter((item): item is string => typeof item === 'string' && item.length > 0);
        if (names.length > 0) {
          next[hostId] = names;
        }
      }
    }
    return next;
  } catch {
    return {};
  }
}

function usePersistedSessionOrder(storageKey: string) {
  const [orderMap, setOrderMap] = useState<SessionOrderMap>(() => readSessionOrderMap(storageKey));

  const updateOrderMap = useCallback(
    (updater: (prev: SessionOrderMap) => SessionOrderMap) => {
      setOrderMap((prev) => {
        const next = updater(prev);
        if (next === prev) return prev;
        try {
          window.localStorage.setItem(storageKey, JSON.stringify(next));
        } catch {
          // Ignore storage quota or private mode errors
        }
        window.dispatchEvent(
          new CustomEvent<SessionOrderMap>(SIDEBAR_SESSION_ORDER_SYNC_EVENT, { detail: next }),
        );
        return next;
      });
    },
    [storageKey],
  );

  useEffect(() => {
    const handleSync = (event: Event) => {
      const custom = event as CustomEvent<SessionOrderMap>;
      if (custom.detail && typeof custom.detail === 'object') {
        setOrderMap(custom.detail);
      }
    };
    const handleStorage = (event: StorageEvent) => {
      if (event.key === storageKey) {
        setOrderMap(readSessionOrderMap(storageKey));
      }
    };
    window.addEventListener(SIDEBAR_SESSION_ORDER_SYNC_EVENT, handleSync);
    window.addEventListener('storage', handleStorage);
    return () => {
      window.removeEventListener(SIDEBAR_SESSION_ORDER_SYNC_EVENT, handleSync);
      window.removeEventListener('storage', handleStorage);
    };
  }, [storageKey]);

  return [orderMap, updateOrderMap] as const;
}

function findVerticalScrollContainer(node: HTMLElement | null): HTMLElement | null {
  let current = node?.parentElement ?? null;
  while (current) {
    const style = window.getComputedStyle(current);
    if (style.overflowY === 'auto' || style.overflowY === 'scroll') {
      return current;
    }
    current = current.parentElement;
  }
  return null;
}

interface ActiveSessionDrag {
  hostId: string;
  sessionName: string;
  virtualGroupKind: VirtualGroupKind | null;
  attached: boolean;
  pointerY: number;
  ghostLeft: number;
  ghostWidth: number;
  offsetY: number;
  targetSessionName: string | null;
  dropPosition: SessionDropPosition | null;
}

function getSidebarSessionKey(
  hostId: string,
  sessionName: string,
  sessionId: string,
  tmuxSocket?: string,
): string {
  if (tmuxSocket) {
    return `${hostId}::sock:${tmuxSocket}::${sessionName || sessionId}`;
  }
  return `${hostId}::${sessionName || sessionId}`;
}

export interface HostTreeSectionProps {
  trees: HostTree[];
  selectedHostId: SelectedHostScope;
  selectedPaneKey: string | null;
  onlyAgents: boolean;
  searchQuery: string;
  archiveFilter?: ArchiveViewFilter;
  conversationRetentionDays?: number;
  onSelectPane: (paneKey: string) => void;
  onTogglePin?: (paneKey: string, pinned: boolean) => void;
  onSetPaneArchived?: (paneKey: string, archived: boolean) => void;
  onArchiveStale?: (req: ArchiveStaleRequest) => Promise<unknown> | void;
  onOpenSettings?: () => void;
  onNewWindow: (hostId: string, sessionName: string) => void;
  onNewPane?: (
    hostId: string,
    sessionName: string,
    windowId: string,
    windowIndex: number,
  ) => void;
  onRenameSession?: (hostId: string, sessionName: string, newSessionName: string) => Promise<void>;
  onMovePane?: (req: MovePaneRequest) => Promise<boolean | void> | void;
  collapsedSessions?: Record<string, boolean>;
  onToggleSession?: (sessionKey: string) => void;
}

interface BatchMenuState {
  sessionKey: string;
  hostId: string;
  sourceKind: PaneSourceKind;
  sessionName: string;
  top: number;
  left: number;
}

export function HostTreeSection({
  trees,
  selectedHostId,
  selectedPaneKey,
  onlyAgents,
  searchQuery,
  archiveFilter = 'active',
  conversationRetentionDays = DEFAULT_CONVERSATION_RETENTION_DAYS,
  onSelectPane,
  onTogglePin,
  onSetPaneArchived,
  onArchiveStale,
  onOpenSettings,
  onNewWindow,
  onNewPane,
  onRenameSession,
  onMovePane,
  collapsedSessions: controlledCollapsedSessions,
  onToggleSession: controlledOnToggleSession,
}: HostTreeSectionProps) {
  const { locale, t } = useI18n();
  const [internalCollapsedSessions, setInternalCollapsedSessions] = usePersistedCollapsedSessions(
    SIDEBAR_COLLAPSED_STORAGE_KEY,
  );
  const [internalSearchCollapsedSessions, setInternalSearchCollapsedSessions] = useState<
    Record<string, boolean>
  >({});
  const [sessionOrderMap, updateSessionOrderMap] = usePersistedSessionOrder(
    SIDEBAR_SESSION_ORDER_STORAGE_KEY,
  );
  const [collapsedWindows, setCollapsedWindows] = useState<Record<string, boolean>>({});
  const [searchCollapsedWindows, setSearchCollapsedWindows] = useState<Record<string, boolean>>({});
  const [expandedArchivedDrawers, setExpandedArchivedDrawers] = useState<Record<string, boolean>>(
    {},
  );
  const [openBatchMenu, setOpenBatchMenu] = useState<BatchMenuState | null>(null);
  const [renamingSessionKey, setRenamingSessionKey] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [renamingBusy, setRenamingBusy] = useState(false);
  const [activeDrag, setActiveDrag] = useState<ActiveSessionDrag | null>(null);
  const [draggingPane, setDraggingPane] = useState<PaneMoveDragPayload | null>(null);
  const [paneDropTarget, setPaneDropTarget] = useState<ActivePaneDropTarget | null>(null);

  const sectionRef = useRef<HTMLElement | null>(null);
  const batchMenuRef = useRef<HTMLDivElement | null>(null);
  const sessionCardRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const activeDragRef = useRef<ActiveSessionDrag | null>(null);
  const draggingPaneRef = useRef<PaneMoveDragPayload | null>(null);
  const suppressPaneClickRef = useRef(false);
  const movingPaneBusyRef = useRef(false);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const suppressSessionClickRef = useRef(false);
  const fullOrderedNamesByHostRef = useRef<Record<string, string[]>>({});
  const visibleNamesByHostRef = useRef<Record<string, string[]>>({});

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.();
    };
  }, []);

  const clearPaneDragState = useCallback(() => {
    draggingPaneRef.current = null;
    setDraggingPane(null);
    setPaneDropTarget(null);
    window.setTimeout(() => {
      suppressPaneClickRef.current = false;
    }, 0);
  }, []);

  useEffect(() => {
    if (!draggingPane) return;
    const handleGlobalDragEnd = () => {
      clearPaneDragState();
    };
    window.addEventListener('dragend', handleGlobalDragEnd);
    return () => {
      window.removeEventListener('dragend', handleGlobalDragEnd);
    };
  }, [clearPaneDragState, draggingPane]);

  const handlePaneDragStart = useCallback(
    (e: ReactDragEvent<HTMLDivElement>, pane: PaneInfo) => {
      if (!onMovePane || !isMovableTmuxPane(pane) || activeDragRef.current) {
        e.preventDefault();
        return;
      }
      const payload: PaneMoveDragPayload = {
        paneKey: pane.key,
        hostId: pane.hostId,
        sessionName: pane.sessionName,
        windowId: pane.windowId,
        ...(pane.tmuxSocket ? { tmuxSocket: pane.tmuxSocket } : {}),
      };
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData(PANE_MOVE_DRAG_MIME, JSON.stringify(payload));
      e.dataTransfer.setData('text/plain', pane.target || pane.key);
      suppressPaneClickRef.current = true;
      draggingPaneRef.current = payload;
      setDraggingPane(payload);
      setPaneDropTarget(null);
    },
    [onMovePane],
  );

  const handlePaneDragEnd = useCallback(() => {
    clearPaneDragState();
  }, [clearPaneDragState]);

  const shouldSuppressPaneClick = useCallback(() => suppressPaneClickRef.current, []);

  const executeMovePane = useCallback(
    (req: MovePaneRequest) => {
      if (!onMovePane || movingPaneBusyRef.current) return;
      movingPaneBusyRef.current = true;
      Promise.resolve(onMovePane(req)).finally(() => {
        movingPaneBusyRef.current = false;
      });
    },
    [onMovePane],
  );

  const isValidSessionPaneDrop = useCallback(
    (
      source: PaneMoveDragPayload | null,
      hostId: string,
      session: Pick<TmuxSessionTree, 'sessionId' | 'sessionName' | 'tmuxSocket' | 'windows'>,
    ): boolean => {
      if (!onMovePane || !source) return false;
      if (!isValidTmuxDropSession(session)) return false;
      if (source.hostId !== hostId) return false;
      if (!sameTmuxSocket(source.tmuxSocket, session.tmuxSocket)) return false;
      if (source.sessionName === session.sessionName) return false;
      return true;
    },
    [onMovePane],
  );

  const isValidWindowPaneDrop = useCallback(
    (
      source: PaneMoveDragPayload | null,
      hostId: string,
      session: Pick<TmuxSessionTree, 'sessionId' | 'sessionName' | 'tmuxSocket' | 'windows'>,
      windowId: string,
    ): boolean => {
      if (!onMovePane || !source) return false;
      if (!isValidTmuxDropSession(session)) return false;
      if (source.hostId !== hostId) return false;
      if (!sameTmuxSocket(source.tmuxSocket, session.tmuxSocket)) return false;
      if (source.windowId === windowId) return false;
      return true;
    },
    [onMovePane],
  );

  useEffect(() => {
    if (!openBatchMenu) return;
    const close = () => setOpenBatchMenu(null);
    const onMouseDown = (ev: MouseEvent) => {
      const target = ev.target as HTMLElement | null;
      if (batchMenuRef.current?.contains(target)) return;
      if (target?.closest('[data-persistent-group-menu]')) return;
      close();
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') close();
    };
    window.addEventListener('mousedown', onMouseDown);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', close);
    window.addEventListener('scroll', close, true);
    return () => {
      window.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', close);
      window.removeEventListener('scroll', close, true);
    };
  }, [openBatchMenu]);

  const commitSessionRename = useCallback(
    async (hostId: string, oldName: string) => {
      const next = renameDraft.trim();
      setRenamingSessionKey(null);
      if (!next || next === oldName || !onRenameSession) return;
      setRenamingBusy(true);
      try {
        await onRenameSession(hostId, oldName, next);
        updateSessionOrderMap((prev) => {
          const renamed = renameSessionInOrder(prev[hostId], oldName, next);
          if (!renamed) return prev;
          return { ...prev, [hostId]: renamed };
        });
      } finally {
        setRenamingBusy(false);
      }
    },
    [onRenameSession, renameDraft, updateSessionOrderMap],
  );

  const showHostHeaders = selectedHostId === 'all' || trees.length > 1;
  const trimmedSearch = searchQuery.trim();
  const searching = trimmedSearch.length > 0;

  useEffect(() => {
    setInternalSearchCollapsedSessions({});
    setSearchCollapsedWindows({});
  }, [trimmedSearch]);

  const collapsedSessions =
    controlledCollapsedSessions ??
    (searching ? internalSearchCollapsedSessions : internalCollapsedSessions);
  const activeCollapsedWindows = searching ? searchCollapsedWindows : collapsedWindows;

  const sortedTrees = useMemo(() => {
    return trees.map((hostTree) => {
      const pinnedConversations: TmuxSessionTree[] = [];
      const regularSessions: TmuxSessionTree[] = [];
      for (const session of hostTree.sessions) {
        if (isConversationGroupSession(session)) {
          pinnedConversations.push(session);
        } else {
          regularSessions.push(session);
        }
      }
      pinnedConversations.sort((a, b) => {
        const ra = getPinnedConversationRank(a) ?? 99;
        const rb = getPinnedConversationRank(b) ?? 99;
        if (ra !== rb) return ra - rb;
        return a.sessionName.localeCompare(b.sessionName);
      });
      const orderedRegular = sortSessionsByOrder(
        regularSessions,
        sessionOrderMap[hostTree.host.id],
      );
      return {
        ...hostTree,
        sessions: [...pinnedConversations, ...orderedRegular],
      };
    });
  }, [sessionOrderMap, trees]);

  const filteredTrees = useMemo(() => {
    return sortedTrees.map((hostTree) => {
      const sessions = hostTree.sessions
        .map((session) => {
          const drawerArchivedPanes: PaneInfo[] = [];
          const windows = session.windows
            .map((win) => {
              const matched = win.panes.filter((p) => {
                if (onlyAgents && !p.isAgent) return false;
                return matchesPaneSearch(p, searchQuery);
              });

              if (searching) {
                const ordered = [...matched].sort(
                  (a, b) => Number(Boolean(a.archived)) - Number(Boolean(b.archived)),
                );
                return { ...win, panes: ordered };
              }

              if (archiveFilter === 'active') {
                const activePanes: PaneInfo[] = [];
                for (const p of matched) {
                  if (p.archived) {
                    drawerArchivedPanes.push(p);
                  } else {
                    activePanes.push(p);
                  }
                }
                return { ...win, panes: activePanes };
              }

              if (archiveFilter === 'archived') {
                return { ...win, panes: matched.filter((p) => Boolean(p.archived)) };
              }

              // archiveFilter === 'all'
              const ordered = [...matched].sort(
                (a, b) => Number(Boolean(a.archived)) - Number(Boolean(b.archived)),
              );
              return { ...win, panes: ordered };
            })
            .filter((w) => w.panes.length > 0);

          drawerArchivedPanes.sort((a, b) => getPaneRecencyTs(b) - getPaneRecencyTs(a));

          return { ...session, windows, drawerArchivedPanes };
        })
        .filter((s) => {
          if (searching) return s.windows.length > 0;
          if (archiveFilter === 'archived') return s.windows.length > 0;
          if (archiveFilter === 'active') {
            return s.windows.length > 0 || s.drawerArchivedPanes.length > 0 || !onlyAgents;
          }
          return s.windows.length > 0 || !onlyAgents;
        });
      return { ...hostTree, sessions };
    });
  }, [archiveFilter, onlyAgents, searchQuery, searching, sortedTrees]);

  fullOrderedNamesByHostRef.current = useMemo(() => {
    const map: Record<string, string[]> = {};
    for (const hostTree of sortedTrees) {
      map[hostTree.host.id] = hostTree.sessions
        .filter((s) => !isConversationGroupSession(s))
        .map((s) => s.sessionName);
    }
    return map;
  }, [sortedTrees]);

  visibleNamesByHostRef.current = useMemo(() => {
    const map: Record<string, string[]> = {};
    for (const hostTree of filteredTrees) {
      map[hostTree.host.id] = hostTree.sessions
        .filter((s) => !isConversationGroupSession(s))
        .map((s) => s.sessionName);
    }
    return map;
  }, [filteredTrees]);

  const handleSessionHeaderPointerDown = useCallback(
    (
      e: ReactPointerEvent<HTMLDivElement>,
      meta: {
        hostId: string;
        sessionName: string;
        virtualGroupKind: VirtualGroupKind | null;
        attached: boolean;
        canReorder: boolean;
      },
    ) => {
      if (!meta.canReorder || renamingBusy || draggingPaneRef.current) return;
      if (e.pointerType === 'mouse' && e.button !== 0) return;

      const targetEl = e.target as HTMLElement | null;
      if (targetEl?.closest('input, [data-session-no-drag="true"]')) return;

      const fromGrip = Boolean(targetEl?.closest('[data-session-drag-handle="true"]'));
      // On touch devices, require the dedicated grip handle so normal vertical scrolling never breaks
      if (e.pointerType === 'touch' && !fromGrip) return;

      if (fromGrip) {
        e.preventDefault();
      }

      dragCleanupRef.current?.();

      const headerRect = e.currentTarget.getBoundingClientRect();
      const startX = e.clientX;
      const startY = e.clientY;
      const offsetY = Math.min(Math.max(e.clientY - headerRect.top, 6), headerRect.height - 6);
      const scrollContainer = findVerticalScrollContainer(sectionRef.current);

      let activated = false;
      let latestPointerY = e.clientY;
      let rafId: number | null = null;
      let prevCursor = '';
      let prevUserSelect = '';

      const computeDropTarget = (
        pointerY: number,
      ): { targetSessionName: string | null; dropPosition: SessionDropPosition | null } => {
        const visibleNames = visibleNamesByHostRef.current[meta.hostId] ?? [];
        if (visibleNames.length <= 1) {
          return { targetSessionName: null, dropPosition: null };
        }

        const cards: Array<{ name: string; rect: DOMRect }> = [];
        for (const name of visibleNames) {
          const el = sessionCardRefs.current.get(`${meta.hostId}::${name}`);
          if (el) {
            cards.push({ name, rect: el.getBoundingClientRect() });
          }
        }
        if (cards.length <= 1) {
          return { targetSessionName: null, dropPosition: null };
        }

        let targetName = cards[cards.length - 1].name;
        let position: SessionDropPosition = 'after';
        for (const card of cards) {
          const midpoint = card.rect.top + card.rect.height / 2;
          if (pointerY < midpoint) {
            targetName = card.name;
            position = 'before';
            break;
          }
        }

        if (!wouldSessionReorderChange(visibleNames, meta.sessionName, targetName, position)) {
          return { targetSessionName: null, dropPosition: null };
        }

        return { targetSessionName: targetName, dropPosition: position };
      };

      const syncDragState = (pointerY: number) => {
        const { targetSessionName, dropPosition } = computeDropTarget(pointerY);
        const nextDrag: ActiveSessionDrag = {
          hostId: meta.hostId,
          sessionName: meta.sessionName,
          virtualGroupKind: meta.virtualGroupKind,
          attached: meta.attached,
          pointerY,
          ghostLeft: headerRect.left,
          ghostWidth: headerRect.width,
          offsetY,
          targetSessionName,
          dropPosition,
        };
        activeDragRef.current = nextDrag;
        setActiveDrag(nextDrag);
      };

      const stepAutoScroll = () => {
        if (!activated) return;
        if (scrollContainer) {
          const rect = scrollContainer.getBoundingClientRect();
          const edgeThreshold = 44;
          let delta = 0;
          if (latestPointerY < rect.top + edgeThreshold) {
            const ratio = Math.min(1, (rect.top + edgeThreshold - latestPointerY) / edgeThreshold);
            delta = -Math.ceil(3 + ratio * 10);
          } else if (latestPointerY > rect.bottom - edgeThreshold) {
            const ratio = Math.min(1, (latestPointerY - (rect.bottom - edgeThreshold)) / edgeThreshold);
            delta = Math.ceil(3 + ratio * 10);
          }
          if (delta !== 0) {
            const prevTop = scrollContainer.scrollTop;
            scrollContainer.scrollTop += delta;
            if (scrollContainer.scrollTop !== prevTop) {
              syncDragState(latestPointerY);
            }
          }
        }
        rafId = window.requestAnimationFrame(stepAutoScroll);
      };

      const finish = (commit: boolean) => {
        window.removeEventListener('pointermove', onPointerMove);
        window.removeEventListener('pointerup', onPointerUp);
        window.removeEventListener('pointercancel', onPointerCancel);
        window.removeEventListener('keydown', onKeyDown);
        if (rafId !== null) {
          window.cancelAnimationFrame(rafId);
          rafId = null;
        }
        dragCleanupRef.current = null;

        if (activated) {
          document.body.style.cursor = prevCursor;
          document.body.style.userSelect = prevUserSelect;

          const current = activeDragRef.current;
          if (commit && current?.targetSessionName && current.dropPosition) {
            const fullNames = fullOrderedNamesByHostRef.current[meta.hostId] ?? [];
            const reordered = reorderSessionNames(
              fullNames,
              meta.sessionName,
              current.targetSessionName,
              current.dropPosition,
            );
            updateSessionOrderMap((prev) => ({
              ...prev,
              [meta.hostId]: reordered,
            }));
          }

          activeDragRef.current = null;
          setActiveDrag(null);
          window.setTimeout(() => {
            suppressSessionClickRef.current = false;
          }, 0);
        }
      };

      const onPointerMove = (moveEv: PointerEvent) => {
        latestPointerY = moveEv.clientY;
        if (!activated) {
          const dx = moveEv.clientX - startX;
          const dy = moveEv.clientY - startY;
          const shouldStart = fromGrip ? Math.hypot(dx, dy) >= 3 : Math.abs(dy) >= 6;
          if (!shouldStart) return;

          activated = true;
          suppressSessionClickRef.current = true;
          prevCursor = document.body.style.cursor;
          prevUserSelect = document.body.style.userSelect;
          document.body.style.cursor = 'grabbing';
          document.body.style.userSelect = 'none';
          syncDragState(moveEv.clientY);
          rafId = window.requestAnimationFrame(stepAutoScroll);
        } else {
          moveEv.preventDefault();
          syncDragState(moveEv.clientY);
        }
      };

      const onPointerUp = () => finish(true);
      const onPointerCancel = () => finish(false);
      const onKeyDown = (keyEv: KeyboardEvent) => {
        if (keyEv.key === 'Escape') {
          keyEv.preventDefault();
          finish(false);
        }
      };

      dragCleanupRef.current = () => finish(false);
      window.addEventListener('pointermove', onPointerMove, { passive: false });
      window.addEventListener('pointerup', onPointerUp);
      window.addEventListener('pointercancel', onPointerCancel);
      window.addEventListener('keydown', onKeyDown);
    },
    [renamingBusy, updateSessionOrderMap],
  );

  const totalMatchedPanes = filteredTrees.reduce(
    (sum, ht) =>
      sum +
      ht.sessions.reduce(
        (sSum, s) =>
          sSum +
          s.windows.reduce((wSum, w) => wSum + w.panes.length, 0) +
          s.drawerArchivedPanes.length,
        0,
      ),
    0,
  );

  const toggleSession = (key: string) => {
    if (controlledOnToggleSession) {
      controlledOnToggleSession(key);
      return;
    }
    if (searching) {
      setInternalSearchCollapsedSessions((prev) => ({ ...prev, [key]: !prev[key] }));
      return;
    }
    setInternalCollapsedSessions((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const toggleWindow = (key: string) => {
    if (searching) {
      setSearchCollapsedWindows((prev) => ({ ...prev, [key]: !prev[key] }));
      return;
    }
    setCollapsedWindows((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const toggleArchivedDrawer = (sessionKey: string) => {
    setExpandedArchivedDrawers((prev) => ({ ...prev, [sessionKey]: !prev[sessionKey] }));
  };

  const batchArchiveDays =
    conversationRetentionDays > 0 ? conversationRetentionDays : DEFAULT_CONVERSATION_RETENTION_DAYS;

  return (
    <section ref={sectionRef} className="flex flex-col pb-3">
      {filteredTrees.length === 0 ||
      (totalMatchedPanes === 0 && (searching || archiveFilter === 'archived')) ? (
        <div className="px-3.5 py-6 text-center text-[12px] text-[var(--text-muted)]">
          {searching
            ? t('tree.emptySearch')
            : archiveFilter === 'archived'
              ? t('archive.emptyArchived')
              : t('tree.emptyScope')}
        </div>
      ) : (
        <div className="space-y-2.5 p-2.5">
          {filteredTrees.map((hostTree) => (
            <div key={hostTree.host.id}>
              {showHostHeaders && (
                <div className="sticky top-0 z-20 -mx-2.5 mb-1.5 flex h-[34px] items-center bg-[var(--bg-surface-1)] px-2.5">
                  <div className="flex h-[26px] w-full items-center justify-between rounded-md border border-[var(--border-subtle)] bg-[var(--bg-header-strip)] px-2.5 text-[11px] font-semibold text-[var(--text-secondary)]">
                    <span className="flex min-w-0 items-center gap-1.5">
                      <HostStatusDot state={hostTree.host.connectionState} />
                      <Server className="h-3 w-3 shrink-0" />
                      <span className="truncate">
                        {localizeHostName(hostTree.host.name, hostTree.host.isLocal, locale)}
                      </span>
                    </span>
                    {hostTree.host.latencyMs != null && hostTree.host.connectionState === 'connected' && (
                      <span className="font-mono-code tabular-nums text-[var(--text-muted)]">
                        {hostTree.host.latencyMs}ms
                      </span>
                    )}
                  </div>
                </div>
              )}

              {hostTree.sessions.length === 0 ? (
                <div className="px-3 py-2 text-[11px] text-[var(--text-muted)]">
                  {hostTree.host.connectionState === 'error'
                    ? hostTree.host.errorMessage || t('tree.connError')
                    : onlyAgents
                      ? t('tree.noActiveAgents')
                      : t('tree.noActiveSessions')}
                </div>
              ) : (
                <div className="space-y-2">
                  {hostTree.sessions.map((session, sessionIdx) => {
                    const sessionKey = getSidebarSessionKey(
                      hostTree.host.id,
                      session.sessionName,
                      session.sessionId,
                      session.tmuxSocket,
                    );
                    const cardRefKey = `${hostTree.host.id}::${session.sessionName}`;
                    const isSessionCollapsed = Boolean(collapsedSessions[sessionKey]);
                    const virtualGroupKind = getVirtualGroupKind(session.sessionId);
                    const persistentSourceKind = getPersistentGroupSourceKind(session.sessionId);
                    const specialConversationGroup = getSpecialConversationGroupKind(session);
                    const isSpecialConversationGroup = specialConversationGroup !== null;
                    const showTerminalSessionsDivider =
                      !isSpecialConversationGroup &&
                      sessionIdx > 0 &&
                      isConversationGroupSession(hostTree.sessions[sessionIdx - 1]);
                    const isVirtualGroup = isVirtualSessionId(session.sessionId);
                    const isExternalSocketSession = Boolean(session.tmuxSocket);
                    const canMutateSession =
                      !isVirtualGroup && !isSpecialConversationGroup && !isExternalSocketSession;
                    const drawerArchivedCount = session.drawerArchivedPanes.length;
                    const hasZeroActiveOnlyArchived =
                      !searching &&
                      archiveFilter === 'active' &&
                      session.windows.length === 0 &&
                      drawerArchivedCount > 0;
                    const isDrawerExpanded = Boolean(expandedArchivedDrawers[sessionKey]);
                    const isRenamingThis = renamingSessionKey === sessionKey;
                    const reorderableCount = hostTree.sessions.filter(
                      (s) => !isConversationGroupSession(s),
                    ).length;
                    const canReorder =
                      !isSpecialConversationGroup && reorderableCount > 1 && !isRenamingThis;
                    const isSessionDropTarget =
                      paneDropTarget?.kind === 'session' && paneDropTarget.key === sessionKey;
                    const canAcceptTmuxPaneDrop =
                      Boolean(onMovePane) && isValidTmuxDropSession(session);
                    const isBeingDragged =
                      activeDrag?.hostId === hostTree.host.id &&
                      activeDrag.sessionName === session.sessionName;
                    const dropIndicator =
                      activeDrag?.hostId === hostTree.host.id &&
                      activeDrag.targetSessionName === session.sessionName
                        ? activeDrag.dropPosition
                        : null;
                    const sAttention = session.attentionCount;
                    const sUnread = session.unreadCount;
                    const sRunning = session.runningCount;
                    const sMonitoring = session.monitoringCount ?? 0;

                    return (
                      <Fragment key={sessionKey}>
                        {showTerminalSessionsDivider && (
                          <div
                            data-terminal-sessions-divider="true"
                            className="flex items-center gap-2 px-1 pt-1.5 pb-0.5 select-none"
                          >
                            <span className="h-px flex-1 bg-[var(--border-subtle)]" />
                            <span className="inline-flex items-center gap-1 text-[10px] font-semibold tracking-wider text-[var(--text-muted)] uppercase">
                              <Terminal className="h-2.5 w-2.5 opacity-75" />
                              <span>{t('tree.terminalSessionsSection')}</span>
                            </span>
                            <span className="h-px flex-1 bg-[var(--border-subtle)]" />
                          </div>
                        )}
                        <div
                          ref={(el) => {
                            if (el) {
                              sessionCardRefs.current.set(cardRefKey, el);
                            } else {
                              sessionCardRefs.current.delete(cardRefKey);
                            }
                          }}
                          data-session-card={session.sessionName}
                          data-session-id={session.sessionId}
                          data-virtual-group={virtualGroupKind ?? undefined}
                          data-special-conversation-group={specialConversationGroup ?? undefined}
                          onDragOver={
                            !canAcceptTmuxPaneDrop
                              ? (e) => {
                                  if (
                                    activeDragRef.current ||
                                    !isPaneMoveDragEvent(e.dataTransfer, draggingPaneRef.current)
                                  ) {
                                    return;
                                  }
                                  e.dataTransfer.dropEffect = 'none';
                                  setPaneDropTarget((prev) => (prev ? null : prev));
                                }
                              : undefined
                          }
                          className="relative"
                        >
                        {dropIndicator === 'before' && (
                          <div
                            data-session-drop-indicator="before"
                            className="pointer-events-none absolute -top-[5px] right-0 left-0 z-30 flex items-center"
                            aria-hidden="true"
                          >
                            <span className="-ml-0.5 h-2 w-2 shrink-0 rounded-full bg-[var(--color-accent)] shadow-[0_0_0_2px_var(--bg-surface-1)]" />
                            <span className="h-[2px] flex-1 rounded-full bg-[var(--color-accent)]" />
                          </div>
                        )}

                        <div
                          onClick={(e) => {
                            if (isRenamingThis || suppressSessionClickRef.current) return;
                            if (e.target !== e.currentTarget) return;
                            if (
                              isSessionCollapsed ||
                              e.clientY <= e.currentTarget.getBoundingClientRect().top + 2
                            ) {
                              toggleSession(sessionKey);
                            }
                          }}
                          className={clsx(
                            'overflow-clip rounded-lg border bg-[var(--bg-inset)]/45 transition-opacity',
                            isSessionCollapsed && !isRenamingThis && 'cursor-pointer',
                            isBeingDragged
                              ? 'border-[var(--border-accent)] opacity-45'
                              : isSessionDropTarget
                                ? 'border-[var(--color-accent)]'
                                : 'border-[var(--border-subtle)]',
                          )}
                        >
                          {/* Sticky Session Header Band */}
                          <div
                            data-session-header={session.sessionName}
                            data-pane-drop-active={isSessionDropTarget ? 'session' : undefined}
                            onClick={(e) => {
                              if (isRenamingThis || suppressSessionClickRef.current) return;
                              const targetEl = e.target as HTMLElement | null;
                              if (targetEl?.closest('input, [data-session-no-drag="true"], button')) {
                                return;
                              }
                              toggleSession(sessionKey);
                            }}
                            onPointerDown={(e) =>
                              handleSessionHeaderPointerDown(e, {
                                hostId: hostTree.host.id,
                                sessionName: session.sessionName,
                                virtualGroupKind,
                                attached: session.attached,
                                canReorder,
                              })
                            }
                            onDragOver={(e) => {
                              if (
                                activeDragRef.current ||
                                !isPaneMoveDragEvent(e.dataTransfer, draggingPaneRef.current)
                              ) {
                                return;
                              }
                              const source =
                                draggingPaneRef.current ?? readPaneDragPayload(e.dataTransfer);
                              if (!isValidSessionPaneDrop(source, hostTree.host.id, session)) {
                                e.dataTransfer.dropEffect = 'none';
                                setPaneDropTarget((prev) => (prev ? null : prev));
                                return;
                              }
                              e.preventDefault();
                              e.stopPropagation();
                              e.dataTransfer.dropEffect = 'move';
                              setPaneDropTarget((prev) =>
                                prev?.kind === 'session' && prev.key === sessionKey
                                  ? prev
                                  : {
                                      kind: 'session',
                                      key: sessionKey,
                                      hostId: hostTree.host.id,
                                      sessionName: session.sessionName,
                                    },
                              );
                            }}
                            onDragLeave={(e) => {
                              if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
                              setPaneDropTarget((prev) =>
                                prev?.kind === 'session' && prev.key === sessionKey ? null : prev,
                              );
                            }}
                            onDrop={(e) => {
                              if (activeDragRef.current) return;
                              const source =
                                readPaneDragPayload(e.dataTransfer) ?? draggingPaneRef.current;
                              if (!source) return;
                              clearPaneDragState();
                              if (!isValidSessionPaneDrop(source, hostTree.host.id, session)) {
                                return;
                              }
                              e.preventDefault();
                              e.stopPropagation();
                              executeMovePane({
                                sourcePaneKey: source.paneKey,
                                targetHostId: hostTree.host.id,
                                targetSessionName: session.sessionName,
                              });
                            }}
                            className={clsx(
                              'group sticky z-10 flex h-8 items-stretch justify-between gap-1 px-1.5 select-none transition-colors duration-150',
                              !isRenamingThis && 'cursor-pointer',
                              showHostHeaders ? 'top-[33px]' : 'top-0',
                              !isSessionCollapsed &&
                                'border-b border-[var(--border-subtle)] shadow-[var(--shadow-card)]',
                              isSessionDropTarget
                                ? 'bg-[var(--bg-accent-tint)] ring-1 ring-[var(--color-accent)] ring-inset'
                                : isBeingDragged
                                  ? 'bg-[var(--bg-accent-tint)]'
                                  : 'bg-[var(--bg-surface-2)] hover:bg-[var(--bg-elevated)]',
                            )}
                          >
                            {isRenamingThis ? (
                              <div className="flex min-w-0 flex-1 items-center gap-1 pl-0.5">
                                <input
                                  type="text"
                                  autoFocus
                                  value={renameDraft}
                                  disabled={renamingBusy}
                                  onClick={(e) => e.stopPropagation()}
                                  onChange={(e) => setRenameDraft(e.target.value)}
                                  onKeyDown={(e) => {
                                    if (e.key === 'Enter') {
                                      e.preventDefault();
                                      void commitSessionRename(hostTree.host.id, session.sessionName);
                                    } else if (e.key === 'Escape') {
                                      setRenamingSessionKey(null);
                                    }
                                  }}
                                  onBlur={() =>
                                    void commitSessionRename(hostTree.host.id, session.sessionName)
                                  }
                                  className="h-6 min-w-0 flex-1 rounded border border-[var(--color-accent)] bg-[var(--bg-surface-1)] px-1.5 font-mono-code text-[11.5px] font-semibold text-[var(--text-primary)] focus:outline-none"
                                />
                                <button
                                  type="button"
                                  data-session-no-drag="true"
                                  onMouseDown={(e) => e.preventDefault()}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setRenamingSessionKey(null);
                                  }}
                                  className="flex h-5 w-5 items-center justify-center rounded text-[var(--text-muted)] hover:bg-[var(--bg-active)]"
                                  aria-label={t('tree.cancelRename')}
                                >
                                  <X className="h-3 w-3" />
                                </button>
                              </div>
                            ) : (
                              <div className="flex min-w-0 flex-1 items-stretch gap-0.5">
                                {canReorder && (
                                  <span
                                    data-session-drag-handle="true"
                                    className="flex h-full w-4 shrink-0 cursor-grab touch-none items-center justify-center rounded text-[var(--text-disabled)] transition-colors hover:bg-[var(--bg-active)] hover:text-[var(--text-secondary)] active:cursor-grabbing"
                                    title={t('tree.dragHandleTitle')}
                                    aria-label={t('tree.dragHandleAria', { name: session.sessionName })}
                                  >
                                    <GripVertical className="h-3.5 w-3.5" strokeWidth={1.8} />
                                  </span>
                                )}
                                <button
                                  type="button"
                                  aria-expanded={!isSessionCollapsed}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    if (suppressSessionClickRef.current) return;
                                    toggleSession(sessionKey);
                                  }}
                                  className="flex h-full min-w-0 flex-1 cursor-pointer items-center gap-1.5 pl-0.5 text-left"
                                  title={
                                    isSpecialConversationGroup
                                      ? t('tree.conversationGroupTooltip')
                                      : canReorder
                                        ? t('tree.sessionReorderTitle', { name: session.sessionName })
                                        : session.sessionName
                                  }
                                >
                                  <ChevronRight
                                    className={clsx(
                                      'h-3.5 w-3.5 shrink-0 transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)]',
                                      isSessionCollapsed
                                        ? 'rotate-0 text-[var(--text-muted)]'
                                        : 'rotate-90 text-[var(--text-secondary)]',
                                    )}
                                  />
                                  {specialConversationGroup === 'antigravity-app' ? (
                                    <MessagesSquare
                                      data-conversation-group-icon="antigravity-app"
                                      className="h-3.5 w-3.5 shrink-0 text-[var(--color-monitoring)]"
                                      strokeWidth={1.9}
                                    />
                                  ) : specialConversationGroup === 'feishu-agent' ? (
                                    <MessagesSquare
                                      data-conversation-group-icon="feishu-agent"
                                      className="h-3.5 w-3.5 shrink-0 text-[var(--color-accent)]"
                                      strokeWidth={1.9}
                                    />
                                  ) : virtualGroupKind === 'kitty' ? (
                                    <Terminal className="h-3 w-3 shrink-0 text-[var(--color-cyan)]" />
                                  ) : virtualGroupKind === 'standalone' ? (
                                    <AppWindow className="h-3 w-3 shrink-0 text-[var(--text-secondary)]" />
                                  ) : null}
                                  <span className="truncate font-mono-code text-[12px] font-semibold text-[var(--text-primary)]">
                                    {session.sessionName}
                                  </span>
                                  {specialConversationGroup === 'feishu-agent' ||
                                  virtualGroupKind === 'feishu' ? (
                                    <span className="shrink-0 rounded border border-[var(--border-accent)]/35 bg-[var(--bg-accent-tint)] px-1 py-[1px] text-[9.5px] font-semibold leading-none text-[var(--color-accent)]">
                                      {t('common.feishuTag')}
                                    </span>
                                  ) : specialConversationGroup === 'antigravity-app' ||
                                    virtualGroupKind === 'antigravity_app' ? (
                                    <span
                                      data-virtual-badge="antigravity_app"
                                      className="shrink-0 rounded border border-[var(--border-monitoring)]/45 bg-[var(--bg-monitoring-tint)]/80 px-1 py-[1px] text-[9.5px] font-semibold leading-none text-[var(--color-monitoring)]"
                                    >
                                      {t('common.antigravityAppBadge')}
                                    </span>
                                  ) : virtualGroupKind === 'kitty' ? (
                                    <span
                                      data-virtual-badge="kitty"
                                      className="shrink-0 rounded border border-[var(--border-running)]/45 bg-[var(--bg-running-tint)]/80 px-1 py-[1px] text-[9.5px] font-semibold leading-none text-[var(--color-cyan)]"
                                    >
                                      {t('common.kittyTag')}
                                    </span>
                                  ) : virtualGroupKind === 'standalone' ? (
                                    <span
                                      data-virtual-badge="standalone"
                                      className="shrink-0 rounded border border-[var(--border-panel)] bg-[var(--bg-surface-1)] px-1 py-[1px] text-[9.5px] font-semibold leading-none text-[var(--text-secondary)]"
                                    >
                                      {t('common.standaloneTag')}
                                    </span>
                                  ) : isExternalSocketSession ? (
                                    <>
                                      <span
                                        data-tmux-socket-badge={session.tmuxSocket}
                                        className="shrink-0 rounded border border-[var(--border-running)]/40 bg-[var(--bg-running-tint)]/70 px-1 py-[1px] font-mono-code text-[9.5px] font-semibold leading-none text-[var(--color-cyan)]"
                                        title={`tmux -L ${session.tmuxSocket}`}
                                      >
                                        {session.tmuxSocket === session.sessionName
                                          ? 'tmux -L'
                                          : `-L ${session.tmuxSocket}`}
                                      </span>
                                      {session.attached && (
                                        <span
                                          className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--color-completed)]"
                                          title={t('tree.attachedTitle')}
                                        />
                                      )}
                                    </>
                                  ) : (
                                    session.attached && (
                                      <span
                                        className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--color-completed)]"
                                        title={t('tree.attachedTitle')}
                                      />
                                    )
                                  )}
                                </button>
                              </div>
                            )}

                            <div className="flex shrink-0 items-center gap-1 tabular-nums">
                              {isSessionDropTarget && (
                                <span
                                  data-pane-drop-hint="session"
                                  className="shrink-0 rounded border border-[var(--border-accent)] bg-[var(--color-accent)]/15 px-1.5 py-[2px] text-[10px] font-semibold leading-none text-[var(--color-accent)]"
                                >
                                  {t('tree.dropIntoSession')}
                                </span>
                              )}
                              {hasZeroActiveOnlyArchived && (
                                <span
                                  data-zero-active-summary="true"
                                  className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface-1)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-muted)]"
                                >
                                  {t('archive.groupSummaryZeroActive', {
                                    count: drawerArchivedCount,
                                  })}
                                </span>
                              )}
                              {sAttention > 0 && (
                                <span className="rounded bg-[var(--bg-attention-tint)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--color-attention)]">
                                  {sAttention}
                                </span>
                              )}
                              {sUnread > 0 && (
                                <span className="rounded bg-[var(--bg-completed-tint)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--color-completed)]">
                                  {sUnread}
                                </span>
                              )}
                              {sRunning > 0 && (
                                <span className="rounded bg-[var(--bg-running-tint)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--color-running)]">
                                  {sRunning}
                                </span>
                              )}
                              {sMonitoring > 0 && (
                                <span
                                  className="rounded bg-[var(--bg-monitoring-tint)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--color-monitoring)]"
                                  title={t('tree.monitoringTitle', { count: sMonitoring })}
                                >
                                  {sMonitoring}
                                </span>
                              )}
                              {persistentSourceKind && (onArchiveStale || onOpenSettings) && (
                                <button
                                  type="button"
                                  data-session-no-drag="true"
                                  data-persistent-group-menu={session.sessionName}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    const rect = e.currentTarget.getBoundingClientRect();
                                    const menuWidth = 208;
                                    const left = Math.max(
                                      8,
                                      Math.min(rect.right - menuWidth, window.innerWidth - menuWidth - 8),
                                    );
                                    const top = Math.max(
                                      8,
                                      Math.min(rect.bottom + 4, window.innerHeight - 140),
                                    );
                                    setOpenBatchMenu((prev) =>
                                      prev?.sessionKey === sessionKey
                                        ? null
                                        : {
                                            sessionKey,
                                            hostId: hostTree.host.id,
                                            sourceKind: persistentSourceKind,
                                            sessionName: session.sessionName,
                                            top,
                                            left,
                                          },
                                    );
                                  }}
                                  className={clsx(
                                    'flex h-6 w-6 items-center justify-center rounded transition-colors',
                                    openBatchMenu?.sessionKey === sessionKey
                                      ? 'bg-[var(--bg-active)] text-[var(--text-primary)]'
                                      : 'text-[var(--text-muted)] opacity-85 hover:bg-[var(--bg-active)] hover:text-[var(--text-primary)] hover:opacity-100',
                                  )}
                                  title={t('archive.batchMenuTitle')}
                                  aria-label={t('archive.batchMenuTitle')}
                                  aria-haspopup="menu"
                                  aria-expanded={openBatchMenu?.sessionKey === sessionKey}
                                >
                                  <MoreVertical className="h-3.5 w-3.5" />
                                </button>
                              )}
                              {canMutateSession && onRenameSession && !isRenamingThis && (
                                <button
                                  type="button"
                                  data-session-no-drag="true"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setRenameDraft(session.sessionName);
                                    setRenamingSessionKey(sessionKey);
                                  }}
                                  className="flex h-6 w-6 items-center justify-center rounded text-[var(--text-muted)] opacity-85 transition-colors hover:bg-[var(--bg-active)] hover:text-[var(--text-primary)] hover:opacity-100"
                                  title={t('tree.renameSessionTitle', { name: session.sessionName })}
                                  aria-label={t('tree.renameSessionTitle', { name: session.sessionName })}
                                >
                                  <Edit3 className="h-3 w-3" />
                                </button>
                              )}
                              {canMutateSession && (
                                <button
                                  type="button"
                                  data-session-no-drag="true"
                                  data-new-window-btn={session.sessionName}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    onNewWindow(hostTree.host.id, session.sessionName);
                                  }}
                                  className="flex h-6 w-6 items-center justify-center rounded text-[var(--text-muted)] opacity-85 transition-colors hover:bg-[var(--bg-active)] hover:text-[var(--text-primary)] hover:opacity-100"
                                  title={t('tree.newWindowTitle', { name: session.sessionName })}
                                  aria-label={t('tree.newWindowAria', { name: session.sessionName })}
                                >
                                  <Plus className="h-3.5 w-3.5" />
                                </button>
                              )}
                            </div>
                          </div>

                          {/* Windows */}
                          <AnimatePresence initial={false}>
                            {!isSessionCollapsed && (
                              <motion.div
                                key="session-body"
                                initial={{ height: 0, opacity: 0 }}
                                animate={{ height: 'auto', opacity: 1 }}
                                exit={{ height: 0, opacity: 0 }}
                                transition={{
                                  height: { duration: 0.22, ease: [0.22, 1, 0.36, 1] },
                                  opacity: { duration: 0.16, ease: 'easeOut' },
                                }}
                                className="overflow-hidden"
                              >
                                <motion.div
                                  initial={{ y: -6 }}
                                  animate={{ y: 0 }}
                                  exit={{ y: -4 }}
                                  transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
                                  className="space-y-1 p-1.5"
                                >
                                  {session.windows.map((win) => {
                                    const winKey = `${sessionKey}::${win.windowId}`;
                                    const isWinCollapsed = Boolean(activeCollapsedWindows[winKey]);
                                    const windowDisplay = `${win.windowIndex}: ${localizeWindowName(win.windowName, locale)}`;
                                    const isWindowDropTarget =
                                      paneDropTarget?.kind === 'window' &&
                                      paneDropTarget.key === winKey;
                                    return (
                                      <div
                                        key={winKey}
                                        data-window-drop-target={`${session.sessionName}:${win.windowIndex}`}
                                        data-window-id={win.windowId}
                                        data-pane-drop-active={
                                          isWindowDropTarget ? 'window' : undefined
                                        }
                                        onDragOver={(e) => {
                                          if (
                                            activeDragRef.current ||
                                            !isPaneMoveDragEvent(
                                              e.dataTransfer,
                                              draggingPaneRef.current,
                                            )
                                          ) {
                                            return;
                                          }
                                          const source =
                                            draggingPaneRef.current ??
                                            readPaneDragPayload(e.dataTransfer);
                                          if (
                                            !isValidWindowPaneDrop(
                                              source,
                                              hostTree.host.id,
                                              session,
                                              win.windowId,
                                            )
                                          ) {
                                            e.stopPropagation();
                                            e.dataTransfer.dropEffect = 'none';
                                            setPaneDropTarget((prev) => (prev ? null : prev));
                                            return;
                                          }
                                          e.preventDefault();
                                          e.stopPropagation();
                                          e.dataTransfer.dropEffect = 'move';
                                          setPaneDropTarget((prev) =>
                                            prev?.kind === 'window' && prev.key === winKey
                                              ? prev
                                              : {
                                                  kind: 'window',
                                                  key: winKey,
                                                  hostId: hostTree.host.id,
                                                  sessionName: session.sessionName,
                                                  windowId: win.windowId,
                                                },
                                          );
                                        }}
                                        onDragLeave={(e) => {
                                          if (
                                            e.currentTarget.contains(e.relatedTarget as Node | null)
                                          ) {
                                            return;
                                          }
                                          setPaneDropTarget((prev) =>
                                            prev?.kind === 'window' && prev.key === winKey
                                              ? null
                                              : prev,
                                          );
                                        }}
                                        onDrop={(e) => {
                                          if (activeDragRef.current) return;
                                          const source =
                                            readPaneDragPayload(e.dataTransfer) ??
                                            draggingPaneRef.current;
                                          if (!source) return;
                                          clearPaneDragState();
                                          if (
                                            !isValidWindowPaneDrop(
                                              source,
                                              hostTree.host.id,
                                              session,
                                              win.windowId,
                                            )
                                          ) {
                                            return;
                                          }
                                          e.preventDefault();
                                          e.stopPropagation();
                                          executeMovePane({
                                            sourcePaneKey: source.paneKey,
                                            targetHostId: hostTree.host.id,
                                            targetSessionName: session.sessionName,
                                            targetWindowId: win.windowId,
                                          });
                                        }}
                                        className={clsx(
                                          'rounded-md transition-colors',
                                          isWindowDropTarget &&
                                            'bg-[var(--bg-accent-tint)] ring-1 ring-[var(--color-accent)]',
                                        )}
                                      >
                                        <div
                                          data-window-header={`${session.sessionName}:${win.windowIndex}`}
                                          onClick={(e) => {
                                            const targetEl = e.target as HTMLElement | null;
                                            if (targetEl?.closest('button, input')) return;
                                            toggleWindow(winKey);
                                          }}
                                          className="group/win flex min-h-[30px] cursor-pointer items-stretch justify-between gap-1 rounded-md px-1 transition-colors duration-150 hover:bg-[var(--bg-hover)] sm:min-h-[28px]"
                                        >
                                          <button
                                            type="button"
                                            aria-expanded={!isWinCollapsed}
                                            onClick={(e) => {
                                              e.stopPropagation();
                                              toggleWindow(winKey);
                                            }}
                                            className="flex min-w-0 flex-1 cursor-pointer items-center justify-between gap-1.5 self-stretch py-1 pr-0.5 pl-1 text-left"
                                          >
                                            <span className="flex min-w-0 items-center gap-1.5">
                                              <ChevronRight
                                                className={clsx(
                                                  'h-3 w-3 shrink-0 transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)]',
                                                  isWinCollapsed
                                                    ? 'rotate-0 text-[var(--text-muted)]'
                                                    : 'rotate-90 text-[var(--text-secondary)]',
                                                )}
                                              />
                                              <span className="font-mono-code text-[11px] font-medium text-[var(--text-muted)] tabular-nums">
                                                {win.windowIndex}:
                                              </span>
                                              <span className="truncate text-[12px] font-medium text-[var(--text-secondary)]">
                                                {localizeWindowName(win.windowName, locale)}
                                              </span>
                                            </span>

                                            <span className="flex shrink-0 items-center gap-1 text-[10px] text-[var(--text-muted)] tabular-nums">
                                              {isWindowDropTarget && (
                                                <span
                                                  data-pane-drop-hint="window"
                                                  className="shrink-0 rounded border border-[var(--border-accent)] bg-[var(--color-accent)]/15 px-1.5 py-[2px] text-[10px] font-semibold leading-none text-[var(--color-accent)]"
                                                >
                                                  {t('tree.dropIntoWindow')}
                                                </span>
                                              )}
                                              {win.attentionCount > 0 && (
                                                <span className="h-1.5 w-1.5 rounded-full bg-[var(--color-attention)]" />
                                              )}
                                              {win.unreadCount > 0 && (
                                                <span className="h-1.5 w-1.5 rounded-full bg-[var(--color-completed)]" />
                                              )}
                                              {(win.monitoringCount ?? 0) > 0 && (
                                                <span className="h-1.5 w-1.5 rounded-full bg-[var(--color-monitoring)]" />
                                              )}
                                              <span className="rounded bg-[var(--bg-surface-2)] px-1.5 py-0.5 text-[10px]">
                                                {win.panes.length}
                                              </span>
                                            </span>
                                          </button>

                                          {canMutateSession && onNewPane && (
                                            <button
                                              type="button"
                                              data-new-pane-btn={`${session.sessionName}:${win.windowIndex}`}
                                              data-window-id={win.windowId}
                                              onClick={(e) => {
                                                e.stopPropagation();
                                                onNewPane(
                                                  hostTree.host.id,
                                                  session.sessionName,
                                                  win.windowId,
                                                  win.windowIndex,
                                                );
                                              }}
                                              className="flex h-7 w-7 shrink-0 self-center items-center justify-center rounded text-[var(--text-muted)] opacity-85 transition-opacity hover:bg-[var(--bg-active)] hover:text-[var(--color-accent)] active:scale-95 sm:h-6 sm:w-6 sm:opacity-45 sm:group-hover/win:opacity-100 sm:focus-visible:opacity-100"
                                              title={t('tree.newPaneTitle', { window: windowDisplay })}
                                              aria-label={t('tree.newPaneAria', { window: windowDisplay })}
                                            >
                                              <Plus className="h-3.5 w-3.5" />
                                            </button>
                                          )}
                                        </div>

                                        <AnimatePresence initial={false}>
                                          {!isWinCollapsed && (
                                            <motion.div
                                              key="window-panes"
                                              initial={{ height: 0, opacity: 0 }}
                                              animate={{ height: 'auto', opacity: 1 }}
                                              exit={{ height: 0, opacity: 0 }}
                                              transition={{
                                                height: { duration: 0.18, ease: [0.22, 1, 0.36, 1] },
                                                opacity: { duration: 0.14, ease: 'easeOut' },
                                              }}
                                              className="overflow-hidden"
                                            >
                                              <motion.div
                                                initial={{ y: -4 }}
                                                animate={{ y: 0 }}
                                                exit={{ y: -3 }}
                                                transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
                                                className="ml-3 mt-0.5 space-y-0.5 border-l border-[var(--border-subtle)] pl-2"
                                              >
                                                {win.panes.map((pane) => {
                                                  const canMovePane =
                                                    Boolean(onMovePane) && isMovableTmuxPane(pane);
                                                  return (
                                                    <TreePaneRow
                                                      key={pane.key}
                                                      pane={pane}
                                                      selected={selectedPaneKey === pane.key}
                                                      onSelect={() => onSelectPane(pane.key)}
                                                      onTogglePin={onTogglePin}
                                                      onSetPaneArchived={onSetPaneArchived}
                                                      canMovePane={canMovePane}
                                                      isDraggingPane={
                                                        draggingPane?.paneKey === pane.key
                                                      }
                                                      onPaneDragStart={handlePaneDragStart}
                                                      onPaneDragEnd={handlePaneDragEnd}
                                                      shouldSuppressClick={shouldSuppressPaneClick}
                                                    />
                                                  );
                                                })}
                                              </motion.div>
                                            </motion.div>
                                          )}
                                        </AnimatePresence>
                                      </div>
                                    );
                                  })}

                                  {/* Per-group collapsed History / Archived footer drawer in Active mode */}
                                  {!searching &&
                                    archiveFilter === 'active' &&
                                    drawerArchivedCount > 0 && (
                                      <div
                                        className={clsx(
                                          session.windows.length > 0 &&
                                            'mt-1 border-t border-[var(--border-subtle)]/80 pt-1',
                                        )}
                                      >
                                        <button
                                          type="button"
                                          data-archived-drawer-toggle={session.sessionName}
                                          aria-expanded={isDrawerExpanded}
                                          onClick={() => toggleArchivedDrawer(sessionKey)}
                                          className="flex h-7 w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2 text-left text-[11.5px] font-medium text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-secondary)]"
                                        >
                                          <span className="flex min-w-0 items-center gap-1.5">
                                            <ChevronRight
                                              className={clsx(
                                                'h-3 w-3 shrink-0 transition-transform duration-150',
                                                isDrawerExpanded && 'rotate-90',
                                              )}
                                            />
                                            <Archive className="h-3 w-3 shrink-0 opacity-80" />
                                            <span className="truncate tabular-nums">
                                              {t('archive.drawerLabel', {
                                                count: drawerArchivedCount,
                                              })}
                                            </span>
                                          </span>
                                        </button>

                                        <AnimatePresence initial={false}>
                                          {isDrawerExpanded && (
                                            <motion.div
                                              key="archived-drawer-body"
                                              initial={{ height: 0, opacity: 0 }}
                                              animate={{ height: 'auto', opacity: 1 }}
                                              exit={{ height: 0, opacity: 0 }}
                                              transition={{ duration: 0.16, ease: 'easeOut' }}
                                              className="overflow-hidden"
                                            >
                                              <div className="mt-0.5 space-y-0.5 pl-1">
                                                {session.drawerArchivedPanes.map((pane) => (
                                                  <TreePaneRow
                                                    key={pane.key}
                                                    pane={pane}
                                                    selected={selectedPaneKey === pane.key}
                                                    onSelect={() => onSelectPane(pane.key)}
                                                    onTogglePin={onTogglePin}
                                                    onSetPaneArchived={onSetPaneArchived}
                                                  />
                                                ))}
                                              </div>
                                            </motion.div>
                                          )}
                                        </AnimatePresence>
                                      </div>
                                    )}
                                </motion.div>
                              </motion.div>
                            )}
                          </AnimatePresence>
                        </div>

                        {dropIndicator === 'after' && (
                          <div
                            data-session-drop-indicator="after"
                            className="pointer-events-none absolute right-0 -bottom-[5px] left-0 z-30 flex items-center"
                            aria-hidden="true"
                          >
                            <span className="-ml-0.5 h-2 w-2 shrink-0 rounded-full bg-[var(--color-accent)] shadow-[0_0_0_2px_var(--bg-surface-1)]" />
                            <span className="h-[2px] flex-1 rounded-full bg-[var(--color-accent)]" />
                          </div>
                        )}
                        </div>
                      </Fragment>
                    );
                  })}
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {activeDrag &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            data-session-drag-ghost="true"
            className="pointer-events-none fixed z-50 flex h-8 items-center gap-1.5 rounded-lg border border-[var(--color-accent)] bg-[var(--bg-surface-2)] px-2 shadow-[var(--shadow-floating)] ring-2 ring-[var(--bg-accent-tint)]"
            style={{
              left: `${activeDrag.ghostLeft}px`,
              top: `${activeDrag.pointerY - activeDrag.offsetY}px`,
              width: `${activeDrag.ghostWidth}px`,
            }}
          >
            <GripVertical className="h-3.5 w-3.5 shrink-0 text-[var(--color-accent)]" />
            {activeDrag.virtualGroupKind === 'feishu' && (
              <MessageSquare className="h-3 w-3 shrink-0 text-[var(--color-accent)]" />
            )}
            {activeDrag.virtualGroupKind === 'kitty' && (
              <Terminal className="h-3 w-3 shrink-0 text-[var(--color-cyan)]" />
            )}
            {activeDrag.virtualGroupKind === 'standalone' && (
              <AppWindow className="h-3 w-3 shrink-0 text-[var(--text-secondary)]" />
            )}
            {activeDrag.virtualGroupKind === 'antigravity_app' && (
              <Sparkles className="h-3 w-3 shrink-0 text-[var(--color-monitoring)]" />
            )}
            <span className="truncate font-mono-code text-[12px] font-semibold text-[var(--text-primary)]">
              {activeDrag.sessionName}
            </span>
            {activeDrag.virtualGroupKind === 'feishu' ? (
              <span className="shrink-0 rounded border border-[var(--border-accent)]/35 bg-[var(--bg-accent-tint)] px-1 py-[1px] text-[9.5px] font-semibold leading-none text-[var(--color-accent)]">
                {t('common.feishuTag')}
              </span>
            ) : activeDrag.virtualGroupKind === 'antigravity_app' ? (
              <span className="shrink-0 rounded border border-[var(--border-monitoring)]/45 bg-[var(--bg-monitoring-tint)]/80 px-1 py-[1px] text-[9.5px] font-semibold leading-none text-[var(--color-monitoring)]">
                {t('common.antigravityAppBadge')}
              </span>
            ) : activeDrag.virtualGroupKind === 'kitty' ? (
              <span className="shrink-0 rounded border border-[var(--border-running)]/45 bg-[var(--bg-running-tint)]/80 px-1 py-[1px] text-[9.5px] font-semibold leading-none text-[var(--color-cyan)]">
                {t('common.kittyTag')}
              </span>
            ) : activeDrag.virtualGroupKind === 'standalone' ? (
              <span className="shrink-0 rounded border border-[var(--border-panel)] bg-[var(--bg-surface-1)] px-1 py-[1px] text-[9.5px] font-semibold leading-none text-[var(--text-secondary)]">
                {t('common.standaloneTag')}
              </span>
            ) : (
              activeDrag.attached && (
                <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--color-completed)]" />
              )
            )}
          </div>,
          document.body,
        )}

      {/* Portal-anchored batch cleanup menu for persistent virtual groups */}
      {openBatchMenu &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={batchMenuRef}
            role="menu"
            data-persistent-batch-menu="true"
            style={{
              top: `${openBatchMenu.top}px`,
              left: `${openBatchMenu.left}px`,
            }}
            className="fixed z-50 w-52 overflow-hidden rounded-lg border border-[var(--border-hover)] bg-[var(--bg-surface-1)] py-1 shadow-[var(--shadow-floating)]"
          >
            {onArchiveStale && (
              <>
                <button
                  type="button"
                  role="menuitem"
                  data-batch-action="archive-older"
                  onClick={() => {
                    const req: ArchiveStaleRequest = {
                      olderThanDays: batchArchiveDays,
                      sourceKind: openBatchMenu.sourceKind,
                      hostId: openBatchMenu.hostId,
                    };
                    setOpenBatchMenu(null);
                    void onArchiveStale(req);
                  }}
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-[12px] text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
                >
                  <Archive className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                  <span className="truncate">
                    {t('archive.batchArchiveOlder', { days: batchArchiveDays })}
                  </span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  data-batch-action="archive-all-idle"
                  onClick={() => {
                    const req: ArchiveStaleRequest = {
                      olderThanDays: 0,
                      sourceKind: openBatchMenu.sourceKind,
                      hostId: openBatchMenu.hostId,
                    };
                    setOpenBatchMenu(null);
                    void onArchiveStale(req);
                  }}
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-[12px] text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
                >
                  <Archive className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                  <span className="truncate">{t('archive.batchArchiveAllIdle')}</span>
                </button>
              </>
            )}
            {onOpenSettings && (
              <>
                {onArchiveStale && <div className="my-1 border-t border-[var(--border-subtle)]" />}
                <button
                  type="button"
                  role="menuitem"
                  data-batch-action="open-settings"
                  onClick={() => {
                    setOpenBatchMenu(null);
                    onOpenSettings();
                  }}
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-[12px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <Settings className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                  <span className="truncate">{t('archive.batchOpenSettings')}</span>
                </button>
              </>
            )}
          </div>,
          document.body,
        )}
    </section>
  );
}

function TreePaneRow({
  pane,
  selected,
  onSelect,
  onTogglePin,
  onSetPaneArchived,
  canMovePane = false,
  isDraggingPane = false,
  onPaneDragStart,
  onPaneDragEnd,
  shouldSuppressClick,
}: {
  pane: PaneInfo;
  selected: boolean;
  onSelect: () => void;
  onTogglePin?: (paneKey: string, pinned: boolean) => void;
  onSetPaneArchived?: (paneKey: string, archived: boolean) => void;
  canMovePane?: boolean;
  isDraggingPane?: boolean;
  onPaneDragStart?: (e: ReactDragEvent<HTMLDivElement>, pane: PaneInfo) => void;
  onPaneDragEnd?: () => void;
  shouldSuppressClick?: () => boolean;
}) {
  const { locale, t } = useI18n();
  const title = getPaneDisplayTitle(pane, locale);
  const isArchived = Boolean(pane.archived);
  const isPersistent = isPersistentConversationSource(pane.sourceKind);
  const isLive = isLiveConversationPane(pane);
  const isDualUnread = isDualMonitoringUnread(pane);
  const isActive =
    pane.status === 'running' || pane.status === 'monitoring' || Boolean(pane.goalProgress?.active);
  const effectiveUnread = isArchived
    ? false
    : isDualUnread
      ? true
      : isActive
        ? false
        : pane.unread;
  const isOpenInApp =
    pane.sourceKind === 'antigravity_app' && Boolean(pane.antigravityAppMeta?.isOpenInApp);
  const showQuickActions =
    (isArchived && Boolean(onSetPaneArchived || onTogglePin)) ||
    (isPersistent && !isArchived && Boolean(onSetPaneArchived || onTogglePin));

  return (
    <div
      role="button"
      tabIndex={0}
      draggable={canMovePane}
      data-tree-pane-row={pane.key}
      data-draggable-pane={canMovePane ? pane.key : undefined}
      data-archived={isArchived ? 'true' : undefined}
      onDragStart={
        canMovePane
          ? (e) => {
              if ((e.target as HTMLElement | null)?.closest('button')) {
                e.preventDefault();
                return;
              }
              onPaneDragStart?.(e, pane);
            }
          : undefined
      }
      onDragEnd={canMovePane ? () => onPaneDragEnd?.() : undefined}
      onClick={() => {
        if (shouldSuppressClick?.()) return;
        onSelect();
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onSelect();
        }
      }}
      className={clsx(
        'group/row flex min-h-[34px] w-full cursor-pointer items-center justify-between gap-1.5 rounded-md border px-2 py-1.5 text-left transition-colors',
        isDraggingPane && 'opacity-45 ring-1 ring-[var(--border-accent)] ring-dashed',
        selected
          ? 'border-[var(--border-accent)] bg-[var(--bg-accent-tint)] text-[var(--text-primary)]'
          : isArchived
            ? 'border-transparent text-[var(--text-muted)] opacity-80 hover:bg-[var(--bg-hover)] hover:text-[var(--text-secondary)] hover:opacity-100'
            : 'border-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
      )}
      title={[
        pane.target,
        pane.sourceKind === 'antigravity_app'
          ? pane.antigravityAppMeta?.projectName || t('common.antigravityApp')
          : pane.currentCommand,
        pane.currentPath,
        canMovePane ? t('tree.dragPaneHint') : null,
      ]
        .filter(Boolean)
        .join(' · ')}
    >
      <span className="flex min-w-0 flex-1 items-center gap-2">
        {isArchived ? (
          <Archive className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
        ) : (
          <StatusLamp
            status={pane.status}
            unread={effectiveUnread}
            pinned={pane.pinned}
            bucket={isDualUnread ? 'unread_completed' : undefined}
            monitoringReplyUnread={pane.monitoringReplyUnread}
          />
        )}
        <span
          className={clsx(
            'truncate text-[12px]',
            isArchived
              ? 'text-[var(--text-muted)]'
              : selected || effectiveUnread || pane.status === 'needs_attention'
                ? 'font-medium text-[var(--text-primary)]'
                : 'text-[var(--text-secondary)]',
          )}
        >
          {title}
        </span>
        {isOpenInApp && (
          <span
            data-app-open-dot="true"
            className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--color-completed)]"
            title={t('agyApp.openInApp')}
          />
        )}
      </span>

      <span className="flex shrink-0 items-center gap-1 tabular-nums">
        {isArchived && (
          <span
            data-archived-badge="true"
            className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] px-1 py-[1px] text-[9.5px] font-medium leading-none text-[var(--text-muted)]"
          >
            {t('archive.badge')}
          </span>
        )}
        {!isArchived && pane.goalProgress?.active && (
          <GoalProgressChip progress={pane.goalProgress} />
        )}
        {showQuickActions && (
          <span
            className="flex shrink-0 items-center gap-0.5 opacity-90 sm:hidden sm:group-hover/row:flex sm:group-focus-within/row:flex"
            onClick={(e) => e.stopPropagation()}
          >
            {isArchived ? (
              <>
                {onSetPaneArchived && (
                  <button
                    type="button"
                    data-row-restore-btn="true"
                    onClick={() => onSetPaneArchived(pane.key, false)}
                    className="flex h-5 w-5 items-center justify-center rounded text-[var(--color-accent)] hover:bg-[var(--bg-active)]"
                    title={t('archive.restoreAction')}
                    aria-label={t('archive.restoreAction')}
                  >
                    <ArchiveRestore className="h-3 w-3" />
                  </button>
                )}
                {onTogglePin && (
                  <button
                    type="button"
                    data-row-pin-btn="true"
                    onClick={() => onTogglePin(pane.key, true)}
                    className="flex h-5 w-5 items-center justify-center rounded text-[var(--text-muted)] hover:bg-[var(--bg-active)] hover:text-[var(--text-primary)]"
                    title={t('queue.pin')}
                    aria-label={t('queue.pin')}
                  >
                    <Pin className="h-3 w-3" />
                  </button>
                )}
              </>
            ) : (
              <>
                {onTogglePin && (
                  <button
                    type="button"
                    data-row-pin-btn="true"
                    onClick={() => onTogglePin(pane.key, !pane.pinned)}
                    className={clsx(
                      'flex h-5 w-5 items-center justify-center rounded hover:bg-[var(--bg-active)]',
                      pane.pinned
                        ? 'text-[var(--color-accent)]'
                        : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]',
                    )}
                    title={pane.pinned ? t('queue.unpin') : t('queue.pin')}
                    aria-label={pane.pinned ? t('queue.unpin') : t('queue.pin')}
                  >
                    <Pin className="h-3 w-3" />
                  </button>
                )}
                {onSetPaneArchived && !isLive && (
                  <button
                    type="button"
                    data-row-archive-btn="true"
                    onClick={() => onSetPaneArchived(pane.key, true)}
                    className="flex h-5 w-5 items-center justify-center rounded text-[var(--text-muted)] hover:bg-[var(--bg-active)] hover:text-[var(--text-primary)]"
                    title={t('archive.archiveAction')}
                    aria-label={t('archive.archiveAction')}
                  >
                    <Archive className="h-3 w-3" />
                  </button>
                )}
              </>
            )}
          </span>
        )}
        <span
          className={clsx(
            'flex items-center gap-1.5',
            showQuickActions && 'sm:group-hover/row:hidden sm:group-focus-within/row:hidden',
          )}
        >
          {!isArchived && (
            <AgentBadge
              kind={pane.agentKind}
              isAgent={pane.isAgent}
              agyVariant={pane.agyVariant}
            />
          )}
          {pane.sourceKind !== 'antigravity_app' && (
            <span className="font-mono-code text-[10px] text-[var(--text-muted)]">
              {pane.sourceKind === 'standalone'
                ? `#${pane.pid}`
                : pane.sourceKind === 'kitty'
                  ? `#${pane.kittyMeta?.windowId ?? pane.paneIndex}`
                  : pane.sourceKind === 'feishu'
                    ? `#${pane.paneIndex}`
                    : `.${pane.paneIndex}`}
            </span>
          )}
        </span>
      </span>
    </div>
  );
}

interface SidebarProps {
  attentionItems: AttentionItem[];
  activeRunningPanes?: PaneInfo[];
  recentCompletedPanes?: PaneInfo[];
  width?: number;
  trees: HostTree[];
  selectedHostId: SelectedHostScope;
  selectedPaneKey: string | null;
  onlyAgents: boolean;
  searchQuery: string;
  onChangeSearch: (q: string) => void;
  searchInputRef: RefObject<HTMLInputElement | null>;
  archiveFilter?: ArchiveViewFilter;
  onChangeArchiveFilter?: (next: ArchiveViewFilter) => void;
  conversationRetentionDays?: number;
  onSelectOverview: () => void;
  onSelectPane: (paneKey: string) => void;
  onToggleRead: (paneKey: string, unread: boolean) => void;
  onTogglePin: (paneKey: string, pinned: boolean) => void;
  onSetPaneArchived?: (paneKey: string, archived: boolean) => void;
  onArchiveStale?: (req: ArchiveStaleRequest) => Promise<unknown> | void;
  onOpenSettings?: () => void;
  onMarkAllRead: () => void;
  onNewWindow: (hostId: string, sessionName: string) => void;
  onNewPane?: (
    hostId: string,
    sessionName: string,
    windowId: string,
    windowIndex: number,
  ) => void;
  onRenameSession?: (hostId: string, sessionName: string, newSessionName: string) => Promise<void>;
  onMovePane?: (req: MovePaneRequest) => Promise<boolean | void> | void;
  hasUnread: boolean;
}

export function Sidebar({
  attentionItems,
  activeRunningPanes = [],
  recentCompletedPanes = [],
  width,
  trees,
  selectedHostId,
  selectedPaneKey,
  onlyAgents,
  searchQuery,
  onChangeSearch,
  searchInputRef,
  archiveFilter: controlledArchiveFilter,
  onChangeArchiveFilter: controlledOnChangeArchiveFilter,
  conversationRetentionDays = DEFAULT_CONVERSATION_RETENTION_DAYS,
  onSelectOverview,
  onSelectPane,
  onToggleRead,
  onTogglePin,
  onSetPaneArchived,
  onArchiveStale,
  onOpenSettings,
  onMarkAllRead,
  onNewWindow,
  onNewPane,
  onRenameSession,
  onMovePane,
  hasUnread,
}: SidebarProps) {
  const { t } = useI18n();
  const [internalArchiveFilter, setInternalArchiveFilter] = useState<ArchiveViewFilter>('active');
  const archiveFilter = controlledArchiveFilter ?? internalArchiveFilter;
  const setArchiveFilter = controlledOnChangeArchiveFilter ?? setInternalArchiveFilter;
  const [collapsedSessions, setCollapsedSessions] = usePersistedCollapsedSessions(
    SIDEBAR_COLLAPSED_STORAGE_KEY,
  );
  const [searchCollapsedSessions, setSearchCollapsedSessions] = useState<Record<string, boolean>>(
    {},
  );
  const [queueRatio, setQueueRatio] = useState<number>(readStoredQueueRatio);
  const [isResizingQueue, setIsResizingQueue] = useState(false);
  const sidebarRef = useRef<HTMLElement | null>(null);
  const queuePanelRef = useRef<HTMLDivElement | null>(null);
  const queueResizeCleanupRef = useRef<(() => void) | null>(null);
  const trimmedSearch = searchQuery.trim();
  const searching = trimmedSearch.length > 0;

  useEffect(() => {
    setSearchCollapsedSessions({});
  }, [trimmedSearch]);

  const activeCollapsedSessions = searching ? searchCollapsedSessions : collapsedSessions;

  useEffect(() => {
    try {
      window.localStorage.setItem(
        SIDEBAR_QUEUE_RATIO_STORAGE_KEY,
        String(Math.round(queueRatio * 10000) / 10000),
      );
    } catch {
      // Ignore storage quota or private mode errors
    }
  }, [queueRatio]);

  useEffect(() => {
    return () => {
      queueResizeCleanupRef.current?.();
    };
  }, []);

  const handleQueueSplitterPointerDown = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      const asideEl = sidebarRef.current;
      if (!asideEl) return;
      const asideRect = asideEl.getBoundingClientRect();
      if (asideRect.height <= 0) return;

      e.preventDefault();
      queueResizeCleanupRef.current?.();

      const startY = e.clientY;
      const startHeightPx =
        queuePanelRef.current?.getBoundingClientRect().height ?? asideRect.height * queueRatio;
      setIsResizingQueue(true);

      const prevCursor = document.body.style.cursor;
      const prevUserSelect = document.body.style.userSelect;
      document.body.style.cursor = 'row-resize';
      document.body.style.userSelect = 'none';

      const onMove = (moveEv: PointerEvent) => {
        const nextHeightPx = startHeightPx + (moveEv.clientY - startY);
        const nextRatio = clampQueueRatio(nextHeightPx / asideRect.height, asideRect.height);
        setQueueRatio(nextRatio);
      };

      const cleanup = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', cleanup);
        window.removeEventListener('pointercancel', cleanup);
        document.body.style.cursor = prevCursor;
        document.body.style.userSelect = prevUserSelect;
        setIsResizingQueue(false);
        queueResizeCleanupRef.current = null;
      };

      queueResizeCleanupRef.current = cleanup;
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', cleanup);
      window.addEventListener('pointercancel', cleanup);
    },
    [queueRatio],
  );

  const handleQueueSplitterDoubleClick = useCallback(() => {
    const asideHeight = sidebarRef.current?.getBoundingClientRect().height;
    setQueueRatio(clampQueueRatio(SIDEBAR_QUEUE_DEFAULT_RATIO, asideHeight));
  }, []);

  const { totalPaneCount, visibleSessionKeys } = useMemo(() => {
    let n = 0;
    const keys: string[] = [];
    for (const ht of trees) {
      for (const s of ht.sessions) {
        let sessionHasActive = false;
        let sessionHasArchived = false;
        for (const w of s.windows) {
          for (const p of w.panes) {
            if (onlyAgents && !p.isAgent) continue;
            if (!matchesPaneSearch(p, searchQuery)) continue;
            if (p.archived) {
              sessionHasArchived = true;
              if (searching || archiveFilter === 'all' || archiveFilter === 'archived') {
                n += 1;
              }
            } else {
              sessionHasActive = true;
              if (searching || archiveFilter !== 'archived') {
                n += 1;
              }
            }
          }
        }
        const includeSession = searching
          ? sessionHasActive || sessionHasArchived
          : archiveFilter === 'archived'
            ? sessionHasArchived
            : sessionHasActive || sessionHasArchived || !onlyAgents;
        if (includeSession) {
          keys.push(getSidebarSessionKey(ht.host.id, s.sessionName, s.sessionId, s.tmuxSocket));
        }
      }
    }
    return { totalPaneCount: n, visibleSessionKeys: keys };
  }, [archiveFilter, onlyAgents, searchQuery, searching, trees]);

  const allSessionsCollapsed =
    visibleSessionKeys.length > 0 &&
    visibleSessionKeys.every((k) => Boolean(activeCollapsedSessions[k]));

  const handleToggleSession = useCallback(
    (sessionKey: string) => {
      if (searching) {
        setSearchCollapsedSessions((prev) => ({ ...prev, [sessionKey]: !prev[sessionKey] }));
        return;
      }
      setCollapsedSessions((prev) => ({ ...prev, [sessionKey]: !prev[sessionKey] }));
    },
    [searching, setCollapsedSessions],
  );

  const handleToggleAllSessions = useCallback(() => {
    if (visibleSessionKeys.length === 0) return;
    const setTarget = searching ? setSearchCollapsedSessions : setCollapsedSessions;
    setTarget((prev) => {
      const next = { ...prev };
      const targetState = !allSessionsCollapsed;
      for (const key of visibleSessionKeys) {
        if (targetState) {
          next[key] = true;
        } else {
          delete next[key];
        }
      }
      return next;
    });
  }, [allSessionsCollapsed, searching, setCollapsedSessions, visibleSessionKeys]);

  const effectiveWidth = width ?? 348;
  const hasQueueContent =
    attentionItems.length > 0 || activeRunningPanes.length > 0 || recentCompletedPanes.length > 0;
  const queueHeightPct = `${Math.round(queueRatio * 1000) / 10}%`;

  return (
    <aside
      ref={sidebarRef}
      className="flex h-full shrink-0 flex-col"
      style={{ width: `${effectiveWidth}px` }}
    >
      {/* Framed Panel 1: Priority Attention Queue, Running/Scheduled & Recent Completed */}
      <div
        ref={queuePanelRef}
        data-sidebar-queue-panel="true"
        className={clsx(
          'am-panel flex shrink-0 flex-col overflow-hidden',
          hasQueueContent ? 'min-h-[112px] max-h-[calc(100%-172px)]' : '',
        )}
        style={hasQueueContent ? { height: queueHeightPct } : undefined}
      >
        <PriorityQueueSection
          items={attentionItems}
          activeRunningPanes={activeRunningPanes}
          recentCompletedPanes={recentCompletedPanes}
          selectedPaneKey={selectedPaneKey}
          showHostTag={selectedHostId === 'all'}
          onSelectPane={onSelectPane}
          onToggleRead={onToggleRead}
          onTogglePin={onTogglePin}
          onMarkAllRead={onMarkAllRead}
          hasUnread={hasUnread}
          compact
          narrow={effectiveWidth < 335}
        />
      </div>

      {/* Vertical Split Resize Handle between Queue Panel and tmux Session Tree */}
      {hasQueueContent ? (
        <div
          role="separator"
          aria-orientation="horizontal"
          aria-label={t('sidebar.resizeQueueAria')}
          aria-valuenow={Math.round(queueRatio * 100)}
          aria-valuemin={Math.round(SIDEBAR_QUEUE_MIN_RATIO * 100)}
          aria-valuemax={Math.round(SIDEBAR_QUEUE_MAX_RATIO * 100)}
          data-resize-sidebar-queue="true"
          onPointerDown={handleQueueSplitterPointerDown}
          onDoubleClick={handleQueueSplitterDoubleClick}
          title={t('sidebar.resizeQueueTitle')}
          className="group relative flex h-3 shrink-0 cursor-row-resize items-center justify-center select-none"
        >
          <div
            className={clsx(
              'pointer-events-none h-[2px] w-full rounded-full transition-colors duration-150',
              isResizingQueue
                ? 'bg-[var(--color-accent)]'
                : 'bg-transparent group-hover:bg-[var(--color-accent)]/75',
            )}
          />
          <div
            className={clsx(
              'pointer-events-none absolute top-1/2 left-1/2 h-1 w-9 -translate-x-1/2 -translate-y-1/2 rounded-full transition-colors duration-150',
              isResizingQueue
                ? 'bg-[var(--color-accent)]'
                : 'bg-[var(--border-panel)] group-hover:bg-[var(--color-accent)]',
            )}
          />
        </div>
      ) : (
        <div className="h-3 shrink-0" aria-hidden="true" />
      )}

      {/* Framed Panel 2: tmux Session · Window · Pane Tree */}
      <div className="am-panel flex min-h-0 flex-1 flex-col overflow-hidden">
        {/* Distinct Tree Header Strip */}
        <div className="flex h-9 shrink-0 items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-header-strip)] px-3.5">
          <div className="flex items-center gap-2">
            <span className="text-[12px] font-semibold tracking-wide text-[var(--text-primary)]">
              {t('sidebar.treeTitle')}
            </span>
            <span className="rounded-full bg-[var(--bg-surface-2)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-secondary)] tabular-nums">
              {totalPaneCount}
            </span>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {visibleSessionKeys.length > 0 && (
              <button
                type="button"
                onClick={handleToggleAllSessions}
                className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface-1)] text-[var(--text-secondary)] transition-all hover:border-[var(--border-hover)] hover:text-[var(--text-primary)] active:scale-[0.97]"
                title={allSessionsCollapsed ? t('sidebar.expandAllSessions') : t('sidebar.collapseAllSessions')}
                aria-label={allSessionsCollapsed ? t('sidebar.expandAll') : t('sidebar.collapseAll')}
              >
                {allSessionsCollapsed ? (
                  <ChevronsUpDown className="h-3.5 w-3.5" strokeWidth={1.75} />
                ) : (
                  <ChevronsDownUp className="h-3.5 w-3.5" strokeWidth={1.75} />
                )}
              </button>
            )}

            <button
              type="button"
              onClick={onSelectOverview}
              className={clsx(
                'inline-flex h-6 shrink-0 items-center gap-1 rounded-md border px-2 text-[11px] font-medium transition-all active:scale-[0.97]',
                selectedPaneKey === null
                  ? 'border-[var(--border-accent)] bg-[var(--bg-accent-tint)] text-[var(--color-accent)]'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-surface-1)] text-[var(--text-secondary)] hover:border-[var(--border-hover)] hover:text-[var(--text-primary)]',
              )}
              title={t('sidebar.overviewTitle')}
            >
              <LayoutGrid className="h-3 w-3" strokeWidth={1.75} />
              <span>{t('sidebar.overview')}</span>
            </button>
          </div>
        </div>

        {/* Search Input Row + Compact Active/All/Archived Filter Pills */}
        <div className="shrink-0 space-y-2 border-b border-[var(--border-subtle)] px-2.5 py-2">
          <div className="relative">
            <Search
              className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]"
              strokeWidth={1.75}
            />
            <input
              ref={searchInputRef}
              type="text"
              value={searchQuery}
              onChange={(e) => onChangeSearch(e.target.value)}
              placeholder={t('sidebar.searchPlaceholder')}
              className="h-8 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-inset)] pr-7 pl-8 text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--color-accent)] focus:outline-none"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => onChangeSearch('')}
                className="absolute top-1/2 right-1.5 flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                aria-label={t('sidebar.clearSearch')}
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>

          <ArchiveFilterPills
            trees={trees}
            onlyAgents={onlyAgents}
            filter={archiveFilter}
            onChange={setArchiveFilter}
          />
        </div>

        {/* Tree Scroll Viewport */}
        <div className="min-h-0 flex-1 overflow-y-auto">
          <HostTreeSection
            trees={trees}
            selectedHostId={selectedHostId}
            selectedPaneKey={selectedPaneKey}
            onlyAgents={onlyAgents}
            searchQuery={searchQuery}
            archiveFilter={archiveFilter}
            conversationRetentionDays={conversationRetentionDays}
            onSelectPane={onSelectPane}
            onTogglePin={onTogglePin}
            onSetPaneArchived={onSetPaneArchived}
            onArchiveStale={onArchiveStale}
            onOpenSettings={onOpenSettings}
            onNewWindow={onNewWindow}
            onNewPane={onNewPane}
            onRenameSession={onRenameSession}
            onMovePane={onMovePane}
            collapsedSessions={activeCollapsedSessions}
            onToggleSession={handleToggleSession}
          />
        </div>
      </div>
    </aside>
  );
}
