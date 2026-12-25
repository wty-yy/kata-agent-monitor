import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import clsx from 'clsx';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  AlertTriangle,
  AppWindow,
  ArrowDown,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Cpu,
  Eye,
  Folder,
  Layers,
  Loader2,
  RefreshCw,
  Sparkles,
  Terminal,
  User,
  Users,
  Wrench,
  XCircle,
} from 'lucide-react';
import {
  isAntigravityAppPaneId,
  type AgentKind,
  type AntigravityAppPaneMeta,
  type AntigravityAppTranscriptResponse,
  type ConversationToolStep,
  type ConversationTurnItem,
  type PaneInfo,
  type StandaloneTranscriptResponse,
} from '@agent-monitor/shared';
import { api } from '../utils/api';
import { formatRelativeTime, shortenPath } from '../utils/format';
import { localizeServerText } from '../i18n';
import { useI18n } from '../hooks/useI18n';
import { AgentBadge, GoalChecklistView, StatusLamp } from './StatusPrimitives';

const STANDALONE_REMARK_PLUGINS = [remarkGfm];

// Hoisted stable Markdown renderers so React reconciles tables in place across poll ticks
// without resetting horizontal scroll positions.
const StandaloneMarkdownTable: NonNullable<Components['table']> = ({ children, ...props }) => (
  <div className="my-2.5 w-full overflow-x-auto rounded-md border border-[var(--border-subtle)]">
    <table {...props}>{children}</table>
  </div>
);

const StandaloneMarkdownLink: NonNullable<Components['a']> = ({ href, children, ...props }) =>
  href && /^https?:\/\//i.test(href) ? (
    <a href={href} target="_blank" rel="noopener noreferrer" {...props}>
      {children}
    </a>
  ) : (
    <span className="font-mono-code text-[12px] text-[var(--color-cyan)]">{children}</span>
  );

const STANDALONE_MARKDOWN_COMPONENTS: Components = {
  table: StandaloneMarkdownTable,
  a: StandaloneMarkdownLink,
};

type UnifiedReadOnlyTranscript = StandaloneTranscriptResponse | AntigravityAppTranscriptResponse;

function isAntigravityAppTranscript(
  t: UnifiedReadOnlyTranscript,
): t is AntigravityAppTranscriptResponse {
  return 'antigravityAppMeta' in t;
}

function isReadOnlyTranscriptEqual(
  prev: UnifiedReadOnlyTranscript | null,
  next: UnifiedReadOnlyTranscript,
): boolean {
  if (!prev) return false;
  if (
    prev.paneKey !== next.paneKey ||
    prev.conversationId !== next.conversationId ||
    prev.sessionTitle !== next.sessionTitle ||
    prev.model !== next.model ||
    prev.cwd !== next.cwd ||
    prev.totalTurns !== next.totalTurns ||
    prev.truncated !== next.truncated ||
    prev.transcriptSource !== next.transcriptSource ||
    prev.terminalLabel !== next.terminalLabel ||
    prev.pid !== next.pid ||
    prev.tty !== next.tty ||
    prev.turns.length !== next.turns.length
  ) {
    return false;
  }
  const prevAgyMeta = isAntigravityAppTranscript(prev) ? prev.antigravityAppMeta : null;
  const nextAgyMeta = isAntigravityAppTranscript(next) ? next.antigravityAppMeta : null;
  return (
    JSON.stringify(prev.turns) === JSON.stringify(next.turns) &&
    JSON.stringify(prev.standaloneMeta) === JSON.stringify(next.standaloneMeta) &&
    JSON.stringify(prevAgyMeta) === JSON.stringify(nextAgyMeta)
  );
}

function getAssistantDisplayName(kind: AgentKind): string {
  switch (kind) {
    case 'agy':
      return 'Antigravity';
    case 'agy2':
      return 'Antigravity (agy2)';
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

function copyTextFallback(text: string): void {
  if (!text) return;
  if (navigator.clipboard?.writeText) {
    void navigator.clipboard.writeText(text).catch(() => {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand('copy');
      } catch {
        // ignore
      }
      document.body.removeChild(ta);
    });
  }
}

function ToolStepRow({ step }: { step: ConversationToolStep }) {
  const [expanded, setExpanded] = useState(false);
  const hasDetail = Boolean(step.argsPreview || step.outputPreview);

  return (
    <div className="rounded-md border border-[var(--border-subtle)]/80 bg-[var(--bg-surface-1)]/75">
      <button
        type="button"
        disabled={!hasDetail}
        onClick={() => hasDetail && setExpanded((v) => !v)}
        className={clsx(
          'flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-[11.5px]',
          hasDetail && 'hover:bg-[var(--bg-hover)]/70',
        )}
      >
        {step.status === 'running' ? (
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--color-running)]" />
        ) : step.status === 'error' ? (
          <XCircle className="h-3.5 w-3.5 shrink-0 text-[var(--color-error)]" />
        ) : (
          <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[var(--color-completed)]" />
        )}
        <span className="min-w-0 flex-1 truncate font-medium text-[var(--text-primary)]">
          {step.summary}
        </span>
        <span className="shrink-0 rounded bg-[var(--bg-surface-2)] px-1.5 py-0.5 font-mono-code text-[10px] text-[var(--text-muted)]">
          {step.name}
        </span>
        {typeof step.exitCode === 'number' && step.exitCode !== 0 && (
          <span className="shrink-0 rounded bg-[var(--bg-error-tint)] px-1.5 py-0.5 font-mono-code text-[10px] text-[var(--color-error)]">
            exit {step.exitCode}
          </span>
        )}
        {hasDetail &&
          (expanded ? (
            <ChevronDown className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
          ) : (
            <ChevronRight className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
          ))}
      </button>

      {expanded && hasDetail && (
        <div className="space-y-1.5 border-t border-[var(--border-subtle)]/70 bg-[var(--bg-inset)]/70 px-2.5 py-2 text-[11px]">
          {step.argsPreview && (
            <div className="font-mono-code break-all text-[var(--text-muted)]">
              {step.argsPreview}
            </div>
          )}
          {step.outputPreview && (
            <pre className="m-0 max-h-44 overflow-auto whitespace-pre-wrap break-words rounded border border-[var(--border-subtle)]/60 bg-[var(--bg-surface-1)] p-2 font-mono-code text-[11px] leading-relaxed text-[var(--text-secondary)]">
              {step.outputPreview}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}

const StandaloneTurnCard = memo(function StandaloneTurnCard({
  turn,
  agentName,
  isLatest,
}: {
  turn: ConversationTurnItem;
  agentName: string;
  isLatest: boolean;
}) {
  const { locale, t } = useI18n();
  const hasSteps = turn.thinkingBlocks.length > 0 || turn.toolSteps.length > 0;
  const [stepsOpen, setStepsOpen] = useState<boolean>(turn.isRunning);
  const [copiedReply, setCopiedReply] = useState(false);

  useEffect(() => {
    if (turn.isRunning) {
      setStepsOpen(true);
    }
  }, [turn.isRunning]);

  const handleCopyReply = () => {
    if (!turn.assistantReply) return;
    copyTextFallback(turn.assistantReply);
    setCopiedReply(true);
    window.setTimeout(() => setCopiedReply(false), 1400);
  };

  return (
    <div className="space-y-2.5" data-standalone-turn={turn.turnIndex}>
      {/* User Prompt Bubble */}
      {turn.userPrompt && (
        <div className="flex justify-end">
          <div className="max-w-[92%] rounded-2xl rounded-tr-sm border border-[var(--border-accent)]/35 bg-[var(--bg-accent-tint)]/75 px-3.5 py-2.5 sm:max-w-[82%]">
            <div className="mb-1 flex items-center justify-between gap-3 text-[10.5px] text-[var(--text-muted)]">
              <span className="inline-flex items-center gap-1 font-medium text-[var(--color-accent)]">
                <User className="h-3 w-3" />
                <span>{t('standalone.userYou')}</span>
              </span>
              {turn.createdAt && (
                <span className="tabular-nums">
                  {formatRelativeTime(turn.createdAt, undefined, locale)}
                </span>
              )}
            </div>
            <div className="whitespace-pre-wrap break-words text-[13px] leading-relaxed text-[var(--text-primary)]">
              {turn.userPrompt}
            </div>
          </div>
        </div>
      )}

      {/* Assistant Response Thread (Thinking/Tools + Markdown Reply) */}
      <div className="space-y-2 pl-0.5">
        {hasSteps && (
          <div className="overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-2)]/55">
            <button
              type="button"
              onClick={() => setStepsOpen((v) => !v)}
              className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-[12px] hover:bg-[var(--bg-hover)]/65"
            >
              <span className="flex min-w-0 items-center gap-2">
                {turn.isRunning ? (
                  <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--color-running)]" />
                ) : (
                  <Wrench className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                )}
                <span className="font-medium text-[var(--text-secondary)]">
                  {turn.isRunning
                    ? t('standalone.thinkingWorking')
                    : t('standalone.thinkingProcess')}
                </span>
                <span className="rounded bg-[var(--bg-surface-1)] px-1.5 py-0.5 font-mono-code text-[10.5px] text-[var(--text-muted)] tabular-nums">
                  {turn.toolSteps.length > 0
                    ? t('standalone.toolStepsCount', { count: turn.toolSteps.length })
                    : t('standalone.thinkingBlocksCount', { count: turn.thinkingBlocks.length })}
                </span>
              </span>
              {stepsOpen ? (
                <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
              )}
            </button>

            <AnimatePresence initial={false}>
              {stepsOpen && (
                <motion.div
                  initial={{ height: 0, opacity: 0 }}
                  animate={{ height: 'auto', opacity: 1 }}
                  exit={{ height: 0, opacity: 0 }}
                  transition={{ duration: 0.16 }}
                  className="overflow-hidden border-t border-[var(--border-subtle)]/70"
                >
                  <div className="space-y-2 px-3 py-2.5">
                    {turn.thinkingBlocks.length > 0 && (
                      <div className="space-y-1.5">
                        {turn.thinkingBlocks.slice(-3).map((thought, idx) => (
                          <div
                            key={idx}
                            className="rounded-md border border-[var(--border-subtle)]/60 bg-[var(--bg-surface-1)]/60 px-2.5 py-2 text-[11.5px] leading-relaxed text-[var(--text-muted)]"
                          >
                            <div className="mb-0.5 flex items-center gap-1 text-[10.5px] font-medium text-[var(--text-secondary)]">
                              <Sparkles className="h-3 w-3 opacity-70" />
                              <span>{t('standalone.thinkingSummary')}</span>
                            </div>
                            <div className="line-clamp-5 whitespace-pre-wrap break-words">
                              {thought}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}

                    {turn.toolSteps.length > 0 && (
                      <div className="space-y-1.5">
                        {turn.toolSteps.map((step) => (
                          <ToolStepRow key={step.id} step={step} />
                        ))}
                      </div>
                    )}
                  </div>
                </motion.div>
              )}
            </AnimatePresence>
          </div>
        )}

        {turn.assistantReply ? (
          <div className="rounded-xl border border-[var(--border-panel)] bg-[var(--bg-surface-1)] px-4 py-3 shadow-xs">
            <div className="mb-2 flex items-center justify-between gap-2 border-b border-[var(--border-subtle)]/70 pb-1.5 text-[11px] text-[var(--text-muted)]">
              <div className="flex min-w-0 items-center gap-2">
                <span className="inline-flex items-center gap-1 font-semibold text-[var(--text-primary)]">
                  <Bot className="h-3.5 w-3.5 text-[var(--color-accent)]" />
                  <span>{agentName}</span>
                </span>
                {turn.model && (
                  <span className="truncate rounded bg-[var(--bg-surface-2)] px-1.5 py-0.5 font-mono-code text-[10px]">
                    {turn.model}
                  </span>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {turn.completedAt && (
                  <span className="tabular-nums">
                    {formatRelativeTime(turn.completedAt, undefined, locale)}
                  </span>
                )}
                <button
                  type="button"
                  onClick={handleCopyReply}
                  className="inline-flex h-6 items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] px-2 text-[10.5px] text-[var(--text-secondary)] hover:border-[var(--border-hover)] hover:text-[var(--text-primary)]"
                >
                  {copiedReply ? (
                    <>
                      <Check className="h-3 w-3 text-[var(--color-completed)]" />
                      <span>{t('common.copied')}</span>
                    </>
                  ) : (
                    <>
                      <Copy className="h-3 w-3" />
                      <span>{t('common.copy')}</span>
                    </>
                  )}
                </button>
              </div>
            </div>

            <div className="am-markdown">
              <ReactMarkdown
                remarkPlugins={STANDALONE_REMARK_PLUGINS}
                components={STANDALONE_MARKDOWN_COMPONENTS}
              >
                {turn.assistantReply}
              </ReactMarkdown>
            </div>
          </div>
        ) : turn.isRunning || isLatest ? (
          turn.isRunning && (
            <div className="flex items-center gap-2.5 rounded-xl border border-[var(--border-running)]/60 bg-[var(--bg-running-tint)]/45 px-3.5 py-2.5 text-[12px] text-[var(--text-secondary)]">
              <Loader2 className="h-4 w-4 shrink-0 animate-spin text-[var(--color-running)]" />
              <span>{t('standalone.generatingReply')}</span>
            </div>
          )
        ) : null}
      </div>
    </div>
  );
});

interface StandaloneConversationViewProps {
  pane: PaneInfo;
  onErrorToast: (msg: string) => void;
  isMobile?: boolean;
}

export function StandaloneConversationView({
  pane,
  onErrorToast,
  isMobile = false,
}: StandaloneConversationViewProps) {
  const { locale, t } = useI18n();
  const isAntigravityApp =
    pane.sourceKind === 'antigravity_app' || isAntigravityAppPaneId(pane.paneId);
  const [rawTranscript, setRawTranscript] = useState<UnifiedReadOnlyTranscript | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const stickBottomRef = useRef(true);
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const activePaneKeyRef = useRef(pane.key);
  activePaneKeyRef.current = pane.key;
  const requestSeqRef = useRef(0);
  const inFlightPaneKeyRef = useRef<string | null>(null);
  const etagRef = useRef<string | null>(null);

  const transcript: UnifiedReadOnlyTranscript | null =
    rawTranscript && rawTranscript.paneKey === pane.key ? rawTranscript : null;

  const meta = transcript?.standaloneMeta ?? pane.standaloneMeta ?? null;
  const transcriptAgyMeta: AntigravityAppPaneMeta | null =
    transcript && isAntigravityAppTranscript(transcript) ? transcript.antigravityAppMeta : null;
  const agyMeta: AntigravityAppPaneMeta | null = pane.antigravityAppMeta ?? transcriptAgyMeta;
  const terminalLabel = isAntigravityApp
    ? t('common.antigravityApp')
    : transcript?.terminalLabel ||
      meta?.terminalLabel ||
      pane.windowName ||
      t('common.standaloneTag');
  const terminalApp = transcript?.terminalApp || meta?.terminalApp || '';
  const pid = transcript?.pid ?? meta?.pid ?? pane.pid;
  const tty = transcript?.tty ?? meta?.tty ?? null;
  const cwd = transcript?.cwd || agyMeta?.workspacePath || pane.currentPath || '';
  const cmdline = meta?.cmdline || pane.currentCommand || '';
  const agentType = transcript?.agentType ?? pane.agentKind;
  const transcriptSource =
    transcript?.transcriptSource ?? (isAntigravityApp ? 'agy' : meta?.transcriptSource ?? 'none');
  const modelName = transcript?.model ?? agyMeta?.model ?? null;
  const projectName = agyMeta?.projectName?.trim() || null;
  const isOpenInApp = Boolean(agyMeta?.isOpenInApp);
  const isAppRunning = Boolean(agyMeta?.isAppRunning);
  const subagentCount = agyMeta?.subagentCount ?? 0;
  const isRunning = pane.status === 'running';
  const assistantName = getAssistantDisplayName(agentType);

  const loadTranscript = useCallback(
    async (silent = false) => {
      const targetKey = pane.key;
      if (inFlightPaneKeyRef.current === targetKey && silent) return;
      const reqSeq = ++requestSeqRef.current;
      inFlightPaneKeyRef.current = targetKey;
      if (!silent) setRefreshing(true);
      try {
        if (isAntigravityApp) {
          const res = await api.fetchAntigravityAppTranscript(
            targetKey,
            50,
            silent ? etagRef.current ?? undefined : undefined,
          );
          if (reqSeq !== requestSeqRef.current || activePaneKeyRef.current !== targetKey) {
            return;
          }
          if (res.etag) {
            etagRef.current = res.etag;
          }
          if (!res.notModified) {
            setRawTranscript((prev) =>
              prev && prev.paneKey === targetKey && isReadOnlyTranscriptEqual(prev, res.data)
                ? prev
                : res.data,
            );
          }
        } else {
          const res = await api.getStandaloneTranscript(targetKey, 50);
          if (reqSeq !== requestSeqRef.current || activePaneKeyRef.current !== targetKey) {
            return;
          }
          setRawTranscript((prev) =>
            prev && prev.paneKey === targetKey && isReadOnlyTranscriptEqual(prev, res)
              ? prev
              : res,
          );
        }
      } catch (err) {
        if (reqSeq !== requestSeqRef.current || activePaneKeyRef.current !== targetKey) {
          return;
        }
        if (!silent) {
          onErrorToast(
            err instanceof Error
              ? err.message
              : isAntigravityApp
                ? t('agyApp.loadFailed')
                : t('standalone.loadFailed'),
          );
        }
      } finally {
        if (reqSeq === requestSeqRef.current && activePaneKeyRef.current === targetKey) {
          inFlightPaneKeyRef.current = null;
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [isAntigravityApp, pane.key, onErrorToast, t],
  );

  // Reset UI state & invalidate any in-flight request cleanly when switching sessions
  useEffect(() => {
    requestSeqRef.current += 1;
    inFlightPaneKeyRef.current = null;
    etagRef.current = null;
    setRawTranscript(null);
    setLoading(true);
    setRefreshing(false);
    stickBottomRef.current = true;
    setShowScrollBottom(false);
  }, [pane.key]);

  // Initial load & auto-refresh when snapshot metadata signals fresh activity/status/reply
  useEffect(() => {
    void loadTranscript(true);
  }, [
    pane.key,
    pane.lastActivityAt,
    pane.status,
    pane.conversationId,
    pane.latestReply?.capturedAt,
    loadTranscript,
  ]);

  // Adaptive background polling (1.5s while running, 15s idle), paused when document hidden
  useEffect(() => {
    const intervalMs = isRunning ? 1500 : 15000;
    const id = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      void loadTranscript(true);
    }, intervalMs);
    const onVisibility = () => {
      if (typeof document !== 'undefined' && !document.hidden) {
        void loadTranscript(true);
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.clearInterval(id);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [isRunning, loadTranscript]);

  const scrollToBottom = useCallback((smooth = false) => {
    const el = scrollRef.current;
    if (!el) return;
    stickBottomRef.current = true;
    setShowScrollBottom(false);
    el.scrollTo({
      top: el.scrollHeight,
      behavior: smooth ? 'smooth' : 'auto',
    });
  }, []);

  const turnSignature = useMemo(() => {
    if (!transcript) return '';
    const last = transcript.turns[transcript.turns.length - 1];
    return `${transcript.totalTurns}:${last?.stepIndex ?? 0}:${last?.toolSteps.length ?? 0}:${last?.assistantReply?.length ?? 0}:${last?.isRunning ? 1 : 0}`;
  }, [transcript]);

  useEffect(() => {
    if (stickBottomRef.current) {
      window.requestAnimationFrame(() => scrollToBottom(false));
    }
  }, [turnSignature, scrollToBottom]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const near = distFromBottom <= 64;
    stickBottomRef.current = near;
    setShowScrollBottom(!near);
  };

  const hasGoalInfo = Boolean(
    pane.goalProgress && (pane.goalProgress.active || pane.goalProgress.totalSteps > 0),
  );
  const detectedProgress = localizeServerText(
    pane.currentProgress?.trim() ||
      pane.goalProgress?.currentStep?.trim() ||
      pane.goalProgress?.phaseLabel?.trim() ||
      pane.statusReason?.trim() ||
      pane.latestReply?.preview?.trim() ||
      '',
    locale,
  );
  const showEmptyProcessCard =
    !loading &&
    (transcriptSource === 'none' || !transcript || transcript.turns.length === 0);

  return (
    <div
      data-standalone-conversation-view="true"
      data-readonly-source={isAntigravityApp ? 'antigravity_app' : 'standalone'}
      className="relative flex min-h-0 flex-1 flex-col overflow-hidden bg-[var(--bg-canvas)]"
    >
      {/* Compact Metadata Strip: Antigravity App OR Standalone Terminal metadata */}
      <div
        data-standalone-header="true"
        className="shrink-0 border-b border-[var(--border-panel)] bg-[var(--bg-surface-1)] px-3 py-2 sm:px-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-[11.5px] text-[var(--text-secondary)] tabular-nums">
            {isAntigravityApp ? (
              <>
                <span
                  data-agy-app-badge="true"
                  className="inline-flex items-center gap-1 rounded-md border border-[var(--border-monitoring)]/50 bg-[var(--bg-monitoring-tint)]/80 px-2 py-0.5 text-[11px] font-semibold text-[var(--color-monitoring)]"
                >
                  <Sparkles className="h-3 w-3 shrink-0" />
                  <span>{t('common.antigravityApp')}</span>
                </span>

                {isOpenInApp && (
                  <span
                    data-agy-app-open-badge="true"
                    className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border-completed)]/55 bg-[var(--bg-completed-tint)]/80 px-2 py-0.5 text-[11px] font-semibold text-[var(--color-completed)]"
                  >
                    <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--color-completed)] am-pulse-attention" />
                    <span>{t('agyApp.openInApp')}</span>
                  </span>
                )}

                {projectName && (
                  <span
                    data-agy-app-project="true"
                    className="inline-flex max-w-[160px] items-center gap-1 truncate rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-primary)]"
                    title={`${t('agyApp.projectLabel')}: ${projectName}`}
                  >
                    <Layers className="h-3 w-3 shrink-0 opacity-70" />
                    <span className="truncate">{projectName}</span>
                  </span>
                )}

                {cwd && (
                  <span
                    className="inline-flex max-w-[200px] items-center gap-1 truncate rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface-2)]/75 px-2 py-0.5 font-mono-code text-[11px] sm:max-w-[300px]"
                    title={cwd}
                  >
                    <Folder className="h-3 w-3 shrink-0 opacity-70" />
                    <span className="truncate">{shortenPath(cwd)}</span>
                  </span>
                )}

                {modelName && (
                  <span
                    data-agy-app-model="true"
                    className="inline-block max-w-[180px] truncate rounded-md border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-2 py-0.5 font-mono-code text-[10.5px] text-[var(--text-muted)]"
                    title={modelName}
                  >
                    {modelName}
                  </span>
                )}

                {subagentCount > 0 && (
                  <span
                    data-agy-app-subagents="true"
                    className="inline-flex items-center gap-1 rounded-md border border-[var(--border-accent)]/40 bg-[var(--bg-accent-tint)]/75 px-2 py-0.5 text-[10.5px] font-medium text-[var(--color-accent)]"
                  >
                    <Users className="h-3 w-3 shrink-0" />
                    <span>{t('agyApp.subagentCount', { count: subagentCount })}</span>
                  </span>
                )}
              </>
            ) : (
              <>
                <span
                  data-standalone-terminal-badge="true"
                  className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hover)]/75 bg-[var(--bg-surface-2)] px-2 py-0.5 text-[11px] font-semibold text-[var(--text-primary)]"
                  title={terminalApp ? `${terminalLabel} (${terminalApp})` : terminalLabel}
                >
                  <AppWindow className="h-3 w-3 shrink-0 text-[var(--color-accent)]" />
                  <span>{terminalLabel}</span>
                </span>

                <span className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-2 py-0.5 font-mono-code text-[11px] text-[var(--text-secondary)]">
                  <Cpu className="h-3 w-3 shrink-0 opacity-70" />
                  <span>{t('standalone.pidLabel', { pid })}</span>
                </span>

                {tty && (
                  <span className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-2 py-0.5 font-mono-code text-[11px] text-[var(--text-secondary)]">
                    <Terminal className="h-3 w-3 shrink-0 opacity-70" />
                    <span>{tty}</span>
                  </span>
                )}

                <AgentBadge kind={agentType} isAgent={pane.isAgent} />

                {modelName && (
                  <span className="hidden rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] px-2 py-0.5 font-mono-code text-[10.5px] text-[var(--text-muted)] sm:inline-block">
                    {modelName}
                  </span>
                )}

                {cwd && (
                  <span
                    className="inline-flex max-w-[220px] items-center gap-1 truncate rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface-2)]/75 px-2 py-0.5 font-mono-code text-[11px] sm:max-w-[300px]"
                    title={cwd}
                  >
                    <Folder className="h-3 w-3 shrink-0 opacity-70" />
                    <span className="truncate">{shortenPath(cwd)}</span>
                  </span>
                )}
              </>
            )}

            {transcript && (transcript.totalTurns > 0 || transcriptSource !== 'none') && (
              <span className="text-[11px] text-[var(--text-muted)]">
                {transcript.totalTurns > transcript.turns.length
                  ? t('standalone.recentTurns', {
                      shown: transcript.turns.length,
                      total: transcript.totalTurns,
                    })
                  : t('standalone.totalTurns', { total: transcript.totalTurns })}
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <span className="hidden items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-2 py-1 text-[10.5px] font-medium text-[var(--text-muted)] sm:inline-flex">
              <Eye className="h-3 w-3 opacity-80" />
              <span>{t('standalone.readOnlyBadge')}</span>
            </span>

            <button
              type="button"
              onClick={() => void loadTranscript(false)}
              disabled={refreshing}
              data-standalone-refresh="true"
              className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-[var(--border-panel)] bg-[var(--bg-surface-1)] px-2 text-[11.5px] font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--border-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
              title={t('standalone.refreshTitle')}
              aria-label={t('standalone.refreshAria')}
            >
              <RefreshCw className={clsx('h-3.5 w-3.5', refreshing && 'animate-spin')} />
              {!isMobile && <span>{t('common.refresh')}</span>}
            </button>
          </div>
        </div>
      </div>

      {/* Scrollable Conversation Thread / Process Status Card */}
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        className="min-h-0 flex-1 overflow-y-auto px-3 py-4 sm:px-6"
      >
        <div className="mx-auto max-w-4xl space-y-5">
          {/* Attention Prompt Banner when standalone agent is awaiting user confirmation */}
          {pane.status === 'needs_attention' &&
            (pane.latestReply?.promptHint || pane.statusReason) && (
              <div className="flex items-start gap-2.5 rounded-xl border border-[var(--border-attention)] bg-[var(--bg-attention-tint)]/75 px-3.5 py-2.5 text-[12px] text-[var(--color-attention)]">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                <div className="min-w-0 flex-1 font-medium">
                  {localizeServerText(
                    pane.latestReply?.promptHint || pane.statusReason || '',
                    locale,
                  )}
                </div>
              </div>
            )}

          {/* Optional Goal / Supervisory Progress Banner */}
          {hasGoalInfo && pane.goalProgress && (
            <div className="rounded-xl border border-[var(--border-monitoring)]/60 bg-[var(--bg-monitoring-tint)]/35 p-3.5">
              {pane.goalProgress.goalTitle && (
                <div className="mb-2 text-[12px] font-semibold text-[var(--text-primary)]">
                  {localizeServerText(pane.goalProgress.goalTitle, locale)}
                </div>
              )}
              <GoalChecklistView progress={pane.goalProgress} />
            </div>
          )}

          {loading && !transcript ? (
            <div className="flex flex-col items-center justify-center py-16 text-[var(--text-muted)]">
              <Loader2 className="h-5 w-5 animate-spin text-[var(--color-accent)]" />
              <div className="mt-2.5 text-[12.5px]">
                {isAntigravityApp ? t('agyApp.loadingTranscript') : t('standalone.loadingTranscript')}
              </div>
            </div>
          ) : showEmptyProcessCard ? (
            <div
              data-standalone-process-card="true"
              className="overflow-hidden rounded-xl border border-[var(--border-panel)] bg-[var(--bg-surface-1)] shadow-xs"
            >
              <div className="flex items-start gap-3 border-b border-[var(--border-subtle)] bg-[var(--bg-header-strip)] px-4 py-3.5">
                <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-[var(--border-panel)] bg-[var(--bg-surface-2)] text-[var(--color-accent)]">
                  {isAntigravityApp ? (
                    <Sparkles className="h-4.5 w-4.5 text-[var(--color-monitoring)]" strokeWidth={1.8} />
                  ) : (
                    <AppWindow className="h-4.5 w-4.5" strokeWidth={1.8} />
                  )}
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="text-[13.5px] font-semibold text-[var(--text-primary)]">
                      {isAntigravityApp ? t('agyApp.emptyTitle') : t('standalone.emptyTitle')}
                    </h2>
                    <StatusLamp status={pane.status} unread={pane.unread} showLabel compact />
                  </div>
                  <p className="mt-1 text-[12px] leading-relaxed text-[var(--text-secondary)]">
                    {isAntigravityApp
                      ? t('agyApp.emptyHint')
                      : transcriptSource === 'none'
                        ? t('standalone.emptyHintNone')
                        : t('standalone.emptyHintWaiting')}
                  </p>
                </div>
              </div>

              <div className="divide-y divide-[var(--border-subtle)]/70 px-4 py-1 text-[12px]">
                {isAntigravityApp ? (
                  <>
                    <div className="grid grid-cols-1 gap-x-6 gap-y-2 py-2.5 sm:grid-cols-2">
                      <div className="flex items-baseline justify-between gap-3 sm:block">
                        <div className="text-[11px] font-medium text-[var(--text-muted)]">
                          {t('agyApp.fieldAppStatus')}
                        </div>
                        <div className="mt-0.5 font-medium text-[var(--text-primary)]">
                          {isOpenInApp
                            ? t('agyApp.openInApp')
                            : isAppRunning
                              ? t('agyApp.appRunning')
                              : t('agyApp.appOffline')}
                        </div>
                      </div>

                      {projectName && (
                        <div className="flex items-baseline justify-between gap-3 sm:block">
                          <div className="text-[11px] font-medium text-[var(--text-muted)]">
                            {t('agyApp.fieldProject')}
                          </div>
                          <div className="mt-0.5 font-medium text-[var(--text-primary)]">
                            {projectName}
                          </div>
                        </div>
                      )}
                    </div>

                    <div className="py-2.5">
                      <div className="text-[11px] font-medium text-[var(--text-muted)]">
                        {t('agyApp.fieldWorkspace')}
                      </div>
                      <div className="mt-0.5 break-all font-mono-code text-[12px] text-[var(--text-primary)]">
                        {cwd || '—'}
                      </div>
                    </div>

                    {(agyMeta?.conversationId || pane.conversationId) && (
                      <div className="py-2.5">
                        <div className="text-[11px] font-medium text-[var(--text-muted)]">
                          {t('agyApp.fieldConversationId')}
                        </div>
                        <div className="mt-0.5 break-all font-mono-code text-[11.5px] text-[var(--text-secondary)]">
                          {agyMeta?.conversationId || pane.conversationId}
                        </div>
                      </div>
                    )}
                  </>
                ) : (
                  <>
                    <div className="grid grid-cols-1 gap-x-6 gap-y-2 py-2.5 sm:grid-cols-2">
                      <div className="flex items-baseline justify-between gap-3 sm:block">
                        <div className="text-[11px] font-medium text-[var(--text-muted)]">
                          {t('standalone.fieldTerminal')}
                        </div>
                        <div className="mt-0.5 font-medium text-[var(--text-primary)]">
                          {terminalLabel}
                          {terminalApp && terminalApp.toLowerCase() !== terminalLabel.toLowerCase() && (
                            <span className="ml-1.5 font-mono-code text-[11px] text-[var(--text-muted)]">
                              ({terminalApp})
                            </span>
                          )}
                        </div>
                      </div>

                      <div className="flex items-baseline justify-between gap-3 sm:block">
                        <div className="text-[11px] font-medium text-[var(--text-muted)]">
                          {t('standalone.fieldPid')} / {t('standalone.fieldTty')}
                        </div>
                        <div className="mt-0.5 font-mono-code text-[var(--text-primary)] tabular-nums">
                          {pid}
                          {tty ? ` · ${tty}` : ''}
                        </div>
                      </div>
                    </div>

                    <div className="py-2.5">
                      <div className="text-[11px] font-medium text-[var(--text-muted)]">
                        {t('standalone.fieldCwd')}
                      </div>
                      <div className="mt-0.5 break-all font-mono-code text-[12px] text-[var(--text-primary)]">
                        {cwd || '—'}
                      </div>
                    </div>

                    {cmdline && (
                      <div className="py-2.5">
                        <div className="text-[11px] font-medium text-[var(--text-muted)]">
                          {t('standalone.fieldCmdline')}
                        </div>
                        <div className="mt-1 overflow-x-auto rounded-md border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-2.5 py-1.5 font-mono-code text-[11.5px] break-all text-[var(--text-secondary)]">
                          {cmdline}
                        </div>
                      </div>
                    )}

                    <div className="py-2.5">
                      <div className="text-[11px] font-medium text-[var(--text-muted)]">
                        {t('standalone.fieldSource')}
                      </div>
                      <div className="mt-0.5 font-mono-code text-[12px] text-[var(--text-secondary)]">
                        {transcriptSource === 'none' ? t('standalone.sourceNone') : transcriptSource}
                      </div>
                    </div>
                  </>
                )}

                {detectedProgress && (
                  <div className="py-2.5">
                    <div className="text-[11px] font-medium text-[var(--text-muted)]">
                      {t('standalone.fieldProgress')}
                    </div>
                    <div className="mt-1 whitespace-pre-wrap break-words text-[12.5px] leading-relaxed text-[var(--text-primary)]">
                      {detectedProgress}
                    </div>
                  </div>
                )}
              </div>
            </div>
          ) : (
            <>
              {transcript && transcript.truncated && (
                <div className="flex justify-center">
                  <span className="rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface-1)] px-3 py-0.5 text-[11px] text-[var(--text-muted)] tabular-nums">
                    {t('standalone.truncatedNotice', {
                      shown: transcript.turns.length,
                      total: transcript.totalTurns,
                    })}
                  </span>
                </div>
              )}

              {transcript?.turns.map((turn, idx) => (
                <StandaloneTurnCard
                  key={`${turn.turnIndex}-${turn.stepIndex}`}
                  turn={turn}
                  agentName={assistantName}
                  isLatest={idx === transcript.turns.length - 1}
                />
              ))}
            </>
          )}
        </div>
      </div>

      {/* Floating compact Scroll-to-Bottom icon button */}
      <AnimatePresence>
        {showScrollBottom && (
          <motion.button
            type="button"
            initial={{ opacity: 0, y: 10, scale: 0.92 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 8, scale: 0.92 }}
            whileTap={{ scale: 0.92 }}
            transition={{ duration: 0.16, ease: 'easeOut' }}
            onClick={() => scrollToBottom(true)}
            title={t('term.scrollBottom')}
            aria-label={t('term.scrollBottom')}
            className="absolute right-4 bottom-16 z-10 inline-flex h-[34px] w-[34px] items-center justify-center rounded-full border border-[var(--border-hover)] bg-[var(--bg-elevated)]/90 text-[var(--text-primary)] backdrop-blur-sm transition-colors hover:border-[var(--color-accent)] hover:bg-[var(--bg-elevated)] hover:text-[var(--color-accent)]"
            style={{ boxShadow: 'var(--shadow-floating)' }}
          >
            <ArrowDown className="h-4 w-4" strokeWidth={2.1} aria-hidden="true" />
          </motion.button>
        )}
      </AnimatePresence>

      {/* Tasteful Read-Only Monitoring Footer Strip (NO broken input box) */}
      <div
        data-standalone-readonly-footer="true"
        className="shrink-0 border-t border-[var(--border-panel)] bg-[var(--bg-header-strip)] px-3 py-2 sm:px-5"
      >
        <div className="mx-auto flex max-w-4xl items-start gap-2 text-[11.5px] leading-snug text-[var(--text-muted)] sm:items-center">
          <span className="mt-0.5 inline-flex shrink-0 items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface-1)] px-1.5 py-0.5 text-[10.5px] font-semibold text-[var(--text-secondary)] sm:mt-0">
            <Eye className="h-3 w-3 text-[var(--color-accent)]" />
            <span>
              {isAntigravityApp
                ? t('agyApp.readOnlyFooterTitle')
                : t('standalone.readOnlyFooterTitle')}
            </span>
          </span>
          <p className="m-0 min-w-0 flex-1 text-[var(--text-secondary)]">
            {isAntigravityApp
              ? isMobile
                ? t('agyApp.readOnlyFooterCompact')
                : t('agyApp.readOnlyFooterDesc')
              : isMobile
                ? t('standalone.readOnlyFooterCompact')
                : t('standalone.readOnlyFooterDesc')}
          </p>
        </div>
      </div>
    </div>
  );
}
