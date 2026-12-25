import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import clsx from 'clsx';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  Folder,
  ImagePlus,
  Inbox,
  Info,
  Loader2,
  MessageSquare,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  SlidersHorizontal,
  Sparkles,
  Square,
  TerminalSquare,
  Trash2,
  User,
  Wrench,
  X,
  XCircle,
  Zap,
} from 'lucide-react';
import type {
  ConversationToolStep,
  ConversationTranscriptResponse,
  ConversationTurnItem,
  FeishuCardActionRequest,
  FeishuCardActionResponse,
  FeishuGoalItem,
  PaneInfo,
} from '@agent-monitor/shared';
import { api } from '../utils/api';
import { clearFeishuDraft, readFeishuDraft, writeFeishuDraft } from '../utils/feishu-drafts';
import { formatRelativeTime, shortenPath } from '../utils/format';
import { isLikelyImageFile, prepareImageUploadPayload } from '../utils/terminal-clipboard';
import { useI18n } from '../hooks/useI18n';

const FEISHU_REMARK_PLUGINS = [remarkGfm];

// Hoisted stable component identities so React reconciles Markdown tables in place
// instead of unmounting/remounting the scrollable <div> wrapper on every poll tick
// (which previously reset horizontal table scrollLeft back to 0).
const FeishuMarkdownTable: NonNullable<Components['table']> = ({ children, ...props }) => (
  <div className="my-2.5 w-full overflow-x-auto rounded-md border border-[var(--border-subtle)]">
    <table {...props}>{children}</table>
  </div>
);

const FeishuMarkdownLink: NonNullable<Components['a']> = ({ href, children, ...props }) =>
  href && /^https?:\/\//i.test(href) ? (
    <a href={href} target="_blank" rel="noopener noreferrer" {...props}>
      {children}
    </a>
  ) : (
    <span className="font-mono-code text-[12px] text-[var(--color-cyan)]">{children}</span>
  );

const FEISHU_MARKDOWN_COMPONENTS: Components = {
  table: FeishuMarkdownTable,
  a: FeishuMarkdownLink,
};

function isTranscriptContentEqual(
  prev: ConversationTranscriptResponse | null,
  next: ConversationTranscriptResponse,
): boolean {
  if (!prev) return false;
  if (
    prev.paneKey !== next.paneKey ||
    prev.conversationId !== next.conversationId ||
    prev.title !== next.title ||
    prev.totalTurns !== next.totalTurns ||
    prev.turns.length !== next.turns.length
  ) {
    return false;
  }
  return (
    JSON.stringify(prev.turns) === JSON.stringify(next.turns) &&
    JSON.stringify(prev.feishuMeta) === JSON.stringify(next.feishuMeta)
  );
}

const MODEL_PRESETS = [
  { label: null, value: '' },
  { label: 'Neon XHigh', value: 'gemini-4-neon-xhigh' },
  { label: 'Neon High', value: 'gemini-4-neon-high' },
  { label: 'Neon Medium', value: 'gemini-4-neon-medium' },
  { label: 'Carbon High', value: 'gemini-4-carbon-high' },
];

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

const TurnCard = memo(function TurnCard({
  turn,
  isLatest,
}: {
  turn: ConversationTurnItem;
  isLatest: boolean;
}) {
  const { t } = useI18n();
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
    <div className="space-y-2.5">
      {/* User Prompt Bubble */}
      <div className="flex justify-end">
        <div className="max-w-[92%] rounded-2xl rounded-tr-sm border border-[var(--border-accent)]/35 bg-[var(--bg-accent-tint)]/75 px-3.5 py-2.5 sm:max-w-[82%]">
          <div className="mb-1 flex items-center justify-between gap-3 text-[10.5px] text-[var(--text-muted)]">
            <span className="inline-flex items-center gap-1 font-medium text-[var(--color-accent)]">
              <User className="h-3 w-3" />
              <span>{t('feishu.userYou')}</span>
            </span>
            {turn.createdAt && (
              <span className="tabular-nums">{formatRelativeTime(turn.createdAt)}</span>
            )}
          </div>
          <div className="whitespace-pre-wrap break-words text-[13px] leading-relaxed text-[var(--text-primary)]">
            {turn.userPrompt}
          </div>
        </div>
      </div>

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
                  {turn.isRunning ? t('feishu.thinkingWorking') : t('feishu.thinkingProcess')}
                </span>
                <span className="rounded bg-[var(--bg-surface-1)] px-1.5 py-0.5 font-mono-code text-[10.5px] text-[var(--text-muted)] tabular-nums">
                  {turn.toolSteps.length > 0
                    ? t('feishu.toolStepsCount', { count: turn.toolSteps.length })
                    : t('feishu.thinkingBlocksCount', { count: turn.thinkingBlocks.length })}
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
                              <span>{t('feishu.thinkingSummary')}</span>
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
                  <span>Antigravity</span>
                </span>
                {turn.model && (
                  <span className="truncate rounded bg-[var(--bg-surface-2)] px-1.5 py-0.5 font-mono-code text-[10px]">
                    {turn.model}
                  </span>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {turn.completedAt && (
                  <span className="tabular-nums">{formatRelativeTime(turn.completedAt)}</span>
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
                remarkPlugins={FEISHU_REMARK_PLUGINS}
                components={FEISHU_MARKDOWN_COMPONENTS}
              >
                {turn.assistantReply}
              </ReactMarkdown>
            </div>
          </div>
        ) : turn.isRunning || isLatest ? (
          turn.isRunning && (
            <div className="flex items-center gap-2.5 rounded-xl border border-[var(--border-running)]/60 bg-[var(--bg-running-tint)]/45 px-3.5 py-2.5 text-[12px] text-[var(--text-secondary)]">
              <Loader2 className="h-4 w-4 shrink-0 animate-spin text-[var(--color-running)]" />
              <span>{t('feishu.generatingReply')}</span>
            </div>
          )
        ) : null}
      </div>
    </div>
  );
});

interface PendingImageItem {
  id: string;
  file: File;
  previewUrl: string;
  name: string;
}

interface ActionFeedbackState {
  id: number;
  paneKey: string;
  type: 'success' | 'info' | 'warning';
  message: string;
}

interface FeishuConversationViewProps {
  pane: PaneInfo;
  localSessionNames: string[];
  onSelectPane?: (paneKey: string) => void;
  onErrorToast: (msg: string) => void;
  isMobile?: boolean;
}

export function FeishuConversationView({
  pane,
  localSessionNames,
  onSelectPane,
  onErrorToast,
  isMobile = false,
}: FeishuConversationViewProps) {
  const { t } = useI18n();
  const activePaneKeyRef = useRef(pane.key);
  activePaneKeyRef.current = pane.key;

  const [transcript, setTranscript] = useState<ConversationTranscriptResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  // Session settings editor
  const [editorOpen, setEditorOpen] = useState(false);
  const [savingSession, setSavingSession] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);
  const [resetConfirm, setResetConfirm] = useState(false);
  const [wsDraft, setWsDraft] = useState('');
  const [acctDraft, setAcctDraft] = useState('');
  const [modelDraft, setModelDraft] = useState('');
  const [autoApproveDraft, setAutoApproveDraft] = useState('');
  const [docAliasDraft, setDocAliasDraft] = useState('');

  // Open in tmux popover
  const [tmuxOpen, setTmuxOpen] = useState(false);
  const [tmuxSessionDraft, setTmuxSessionDraft] = useState('feishu');
  const [tmuxWindowDraft, setTmuxWindowDraft] = useState('');
  const [openingTmux, setOpeningTmux] = useState(false);

  // Direct message composer (persisted per conversation in localStorage)
  const [draft, setDraft] = useState<string>(() => readFeishuDraft(pane.key));
  const [sendingByPane, setSendingByPane] = useState<Record<string, boolean>>({});
  const [cancellingByPane, setCancellingByPane] = useState<Record<string, boolean>>({});
  const sending = Boolean(sendingByPane[pane.key]);
  const cancelling = Boolean(cancellingByPane[pane.key]);

  // Per-conversation unsent image attachments (never leaked across conversation switches)
  const pendingImagesByPaneRef = useRef<Map<string, PendingImageItem[]>>(new Map());
  const [pendingImages, setPendingImages] = useState<PendingImageItem[]>([]);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  // Interactive card actions & expandable previews & in-view feedback toast
  const [busyCardActions, setBusyCardActions] = useState<Record<string, boolean>>({});
  const [expandedApprovalPreviews, setExpandedApprovalPreviews] = useState<Record<string, boolean>>(
    {},
  );
  const [actionFeedback, setActionFeedback] = useState<ActionFeedbackState | null>(null);
  const feedbackTimerRef = useRef<number | null>(null);
  const feedbackSeqRef = useRef(0);

  // Auto-scroll state
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const stickBottomRef = useRef(true);
  const [showScrollBottom, setShowScrollBottom] = useState(false);

  const meta = transcript?.feishuMeta ?? pane.feishuMeta ?? null;
  const queuedMessages = meta?.queuedMessages ?? [];
  const pendingApprovals = meta?.pendingApprovals ?? [];
  const activeGoals = meta?.activeGoals ?? [];
  const isRunning =
    pane.status === 'running' ||
    Boolean(meta?.isFeishuActiveTurn) ||
    Boolean(meta?.isWebRunningTurn);
  const canStopTurn = Boolean(meta?.canCancelTurn || meta?.isWebRunningTurn);
  const shouldFastPoll = isRunning || queuedMessages.length > 0;

  const transcriptInFlightPaneRef = useRef<string | null>(null);

  const clearFeedback = useCallback(() => {
    if (feedbackTimerRef.current !== null) {
      window.clearTimeout(feedbackTimerRef.current);
      feedbackTimerRef.current = null;
    }
    setActionFeedback(null);
  }, []);

  const showFeedback = useCallback(
    (type: 'success' | 'info' | 'warning', message: string, targetPaneKey: string) => {
      if (!message || activePaneKeyRef.current !== targetPaneKey) return;
      if (feedbackTimerRef.current !== null) {
        window.clearTimeout(feedbackTimerRef.current);
      }
      feedbackSeqRef.current += 1;
      const nextId = feedbackSeqRef.current;
      setActionFeedback({ id: nextId, paneKey: targetPaneKey, type, message });
      feedbackTimerRef.current = window.setTimeout(() => {
        setActionFeedback((curr) => (curr && curr.id === nextId ? null : curr));
        feedbackTimerRef.current = null;
      }, 3600);
    },
    [],
  );

  const loadTranscript = useCallback(
    async (silent = false) => {
      const requestedPaneKey = pane.key;
      if (transcriptInFlightPaneRef.current === requestedPaneKey && silent) return;
      transcriptInFlightPaneRef.current = requestedPaneKey;
      if (!silent) setRefreshing(true);
      try {
        const res = await api.getFeishuTranscript(requestedPaneKey, 50);
        if (activePaneKeyRef.current !== requestedPaneKey) return;
        setTranscript((prev) => (isTranscriptContentEqual(prev, res) ? prev : res));
      } catch (err) {
        if (!silent && activePaneKeyRef.current === requestedPaneKey) {
          onErrorToast(err instanceof Error ? err.message : t('feishu.loadFailed'));
        }
      } finally {
        if (transcriptInFlightPaneRef.current === requestedPaneKey) {
          transcriptInFlightPaneRef.current = null;
        }
        if (activePaneKeyRef.current === requestedPaneKey) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [pane.key, onErrorToast, t],
  );

  // Switch conversation: immediately restore per-conversation draft & pending images with zero cross-talk
  useLayoutEffect(() => {
    setTranscript(null);
    setLoading(true);
    setEditorOpen(false);
    setTmuxOpen(false);
    setResetConfirm(false);
    setExpandedApprovalPreviews({});
    clearFeedback();
    stickBottomRef.current = true;
    setShowScrollBottom(false);
    setDraft(readFeishuDraft(pane.key));
    setPendingImages(pendingImagesByPaneRef.current.get(pane.key) ?? []);
  }, [pane.key, clearFeedback]);

  useEffect(() => {
    return () => {
      if (feedbackTimerRef.current !== null) {
        window.clearTimeout(feedbackTimerRef.current);
      }
      for (const items of pendingImagesByPaneRef.current.values()) {
        for (const item of items) {
          URL.revokeObjectURL(item.previewUrl);
        }
      }
      pendingImagesByPaneRef.current.clear();
    };
  }, []);

  const handleDraftChange = useCallback((nextText: string) => {
    const targetPaneKey = activePaneKeyRef.current;
    setDraft(nextText);
    writeFeishuDraft(targetPaneKey, nextText);
  }, []);

  const updatePendingImagesForPane = useCallback(
    (targetPaneKey: string, updater: (prev: PendingImageItem[]) => PendingImageItem[]) => {
      const prev = pendingImagesByPaneRef.current.get(targetPaneKey) ?? [];
      const next = updater(prev);
      if (next.length === 0) {
        pendingImagesByPaneRef.current.delete(targetPaneKey);
      } else {
        pendingImagesByPaneRef.current.set(targetPaneKey, next);
      }
      if (activePaneKeyRef.current === targetPaneKey) {
        setPendingImages(next);
      }
    },
    [],
  );

  const appendPendingImageFiles = useCallback(
    (rawFiles: File[]) => {
      const targetPaneKey = activePaneKeyRef.current;
      const valid = rawFiles.filter((f) => f && f.size > 0 && isLikelyImageFile(f));
      if (valid.length === 0) {
        if (rawFiles.length > 0) {
          onErrorToast(t('term.selectValidImage'));
        }
        return;
      }
      updatePendingImagesForPane(targetPaneKey, (prev) => {
        const remainingSlots = Math.max(0, 6 - prev.length);
        if (remainingSlots <= 0) {
          onErrorToast(t('feishu.maxImages'));
          return prev;
        }
        const added = valid.slice(0, remainingSlots).map((file, idx) => ({
          id: `${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 7)}`,
          file,
          previewUrl: URL.createObjectURL(file),
          name: file.name || `image-${prev.length + idx + 1}.jpg`,
        }));
        return [...prev, ...added];
      });
    },
    [onErrorToast, t, updatePendingImagesForPane],
  );

  const removePendingImage = useCallback(
    (id: string) => {
      const targetPaneKey = activePaneKeyRef.current;
      updatePendingImagesForPane(targetPaneKey, (prev) => {
        const target = prev.find((item) => item.id === id);
        if (target) {
          URL.revokeObjectURL(target.previewUrl);
        }
        return prev.filter((item) => item.id !== id);
      });
    },
    [updatePendingImagesForPane],
  );

  // Initial load & sync whenever MonitorEngine pushes fresher activity/status via WebSocket
  useEffect(() => {
    void loadTranscript(true);
  }, [pane.key, pane.lastActivityAt, pane.status, pane.conversationId, loadTranscript]);

  // Adaptive polling while running or draining queue (1.2s) vs idle (20s safety poll),
  // paused automatically when tab is hidden
  useEffect(() => {
    const intervalMs = shouldFastPoll ? 1200 : 20000;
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
  }, [shouldFastPoll, loadTranscript]);

  // Auto-grow composer textarea from exact single line (32px) up to 160px without visible scrollbar
  const syncTextareaHeight = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    const MIN_H = 32;
    const MAX_H = 160;
    if (!el.value) {
      el.style.height = `${MIN_H}px`;
      el.style.overflowY = 'hidden';
      return;
    }
    el.style.overflowY = 'hidden';
    el.style.height = `${MIN_H}px`;
    const scrollH = el.scrollHeight;
    const nextHeight = Math.max(MIN_H, Math.min(scrollH, MAX_H));
    el.style.height = `${nextHeight}px`;
    el.style.overflowY = scrollH > MAX_H ? 'auto' : 'hidden';
  }, []);

  useLayoutEffect(() => {
    syncTextareaHeight();
  }, [draft, pane.key, syncTextareaHeight]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      syncTextareaHeight();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [syncTextareaHeight]);

  // Sync draft form fields when opening session editor
  useEffect(() => {
    if (!editorOpen || !meta) return;
    setWsDraft(meta.workspaceName || 'notes');
    setAcctDraft(meta.accountOverride || '');
    setModelDraft(meta.modelOverride || '');
    const normalizedAutoApprove = (meta.autoApproveMode || '').trim().toLowerCase();
    setAutoApproveDraft(normalizedAutoApprove === 'none' ? 'off' : normalizedAutoApprove);
    setDocAliasDraft(meta.docAlias || '');
    setResetConfirm(false);
  }, [editorOpen, meta]);

  // Auto-scroll smoothly to bottom on new content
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

  const setActionBusy = useCallback((actionKey: string, busy: boolean) => {
    setBusyCardActions((prev) => {
      if (busy) return { ...prev, [actionKey]: true };
      if (!(actionKey in prev)) return prev;
      const next = { ...prev };
      delete next[actionKey];
      return next;
    });
  }, []);

  const handleCardAction = useCallback(
    async (actionKey: string, payload: FeishuCardActionRequest) => {
      const targetPaneKey = activePaneKeyRef.current;
      const scopedActionKey = `${targetPaneKey}::${actionKey}`;
      setActionBusy(scopedActionKey, true);
      try {
        const res: FeishuCardActionResponse = await api.triggerFeishuCardAction(
          targetPaneKey,
          payload,
        );
        const msg = res.message || (res.ok ? '' : t('feishu.cardActionFailed'));
        if (res.toastType === 'error' || (!res.ok && !res.toastType)) {
          if (msg) onErrorToast(msg);
        } else if (msg) {
          showFeedback(res.toastType || 'info', msg, targetPaneKey);
        }
        if (activePaneKeyRef.current === targetPaneKey) {
          await loadTranscript(true);
        }
      } catch (err) {
        onErrorToast(err instanceof Error ? err.message : t('feishu.cardActionFailed'));
      } finally {
        setActionBusy(scopedActionKey, false);
      }
    },
    [loadTranscript, onErrorToast, setActionBusy, showFeedback, t],
  );

  const handleSaveSession = async (resetConversation = false) => {
    setSavingSession(true);
    try {
      await api.updateFeishuSession(pane.key, {
        workspaceName: wsDraft.trim() || undefined,
        accountOverride: acctDraft.trim() || null,
        modelOverride: modelDraft.trim() || null,
        autoApproveMode: autoApproveDraft.trim() || null,
        docAlias: docAliasDraft.trim(),
        resetConversation,
      });
      setSavedNotice(true);
      setResetConfirm(false);
      window.setTimeout(() => setSavedNotice(false), 1800);
      await loadTranscript(true);
      if (resetConversation) {
        setEditorOpen(false);
      }
    } catch (err) {
      onErrorToast(err instanceof Error ? err.message : t('feishu.saveSessionFailed'));
    } finally {
      setSavingSession(false);
    }
  };

  const handleOpenInTmux = async () => {
    setOpeningTmux(true);
    try {
      const res = await api.openFeishuInTmux(pane.key, {
        sessionName: tmuxSessionDraft.trim() || 'feishu',
        windowName: tmuxWindowDraft.trim() || undefined,
      });
      setTmuxOpen(false);
      if (res.paneKey && onSelectPane) {
        onSelectPane(res.paneKey);
      }
    } catch (err) {
      onErrorToast(err instanceof Error ? err.message : t('feishu.openTmuxFailed'));
    } finally {
      setOpeningTmux(false);
    }
  };

  const handleSend = async (mode?: 'queue' | 'steer') => {
    const targetPaneKey = activePaneKeyRef.current;
    const text = draft.trim();
    const imagesToUpload = [...(pendingImagesByPaneRef.current.get(targetPaneKey) ?? [])];
    if ((!text && imagesToUpload.length === 0) || sendingByPane[targetPaneKey]) return;

    setSendingByPane((prev) => ({ ...prev, [targetPaneKey]: true }));
    try {
      const uploadedPaths: string[] = [];
      for (const item of imagesToUpload) {
        const payload = await prepareImageUploadPayload(item.file);
        const res = await api.uploadFeishuImage(targetPaneKey, {
          mimeType: payload.mimeType,
          dataBase64: payload.dataBase64,
        });
        uploadedPaths.push(res.path);
      }

      let finalText = text;
      if (uploadedPaths.length > 0) {
        const imgBlock = uploadedPaths
          .map((p) => t('feishu.uploadedImageTag', { path: p }))
          .join('\n');
        finalText = text
          ? `${imgBlock}\n\n${text}`
          : `${imgBlock}\n\n${t('feishu.uploadedImagePrompt')}`;
      }

      const res = await api.sendFeishuMessage(targetPaneKey, finalText, mode);

      // Clear draft & uploaded images strictly for the conversation that sent the message
      clearFeishuDraft(targetPaneKey);
      const uploadedIdSet = new Set(imagesToUpload.map((item) => item.id));
      updatePendingImagesForPane(targetPaneKey, (prev) => {
        for (const item of prev) {
          if (uploadedIdSet.has(item.id)) {
            URL.revokeObjectURL(item.previewUrl);
          }
        }
        return prev.filter((item) => !uploadedIdSet.has(item.id));
      });

      if (activePaneKeyRef.current === targetPaneKey) {
        setDraft('');
        stickBottomRef.current = true;
        if (res.queued) {
          const feedbackMsg =
            typeof res.queueLength === 'number' && res.queueLength > 0
              ? t('feishu.queuedFeedback', { count: res.queueLength })
              : t('feishu.queuedFeedbackSimple');
          showFeedback('info', feedbackMsg, targetPaneKey);
        } else if (res.steered) {
          showFeedback('success', t('feishu.steeredFeedback'), targetPaneKey);
        }
      }

      if (res.delivery === 'tmux' && res.paneKey !== targetPaneKey && onSelectPane) {
        onSelectPane(res.paneKey);
        return;
      }

      if (res.queued || res.steered) {
        if (activePaneKeyRef.current === targetPaneKey) {
          void loadTranscript(true);
        }
        window.setTimeout(() => {
          if (activePaneKeyRef.current === targetPaneKey) {
            void loadTranscript(true);
          }
        }, 350);
      } else {
        window.setTimeout(() => {
          if (activePaneKeyRef.current === targetPaneKey) {
            void loadTranscript(true);
          }
        }, 250);
      }
    } catch (err) {
      const code = err instanceof Error ? err.message : '';
      const msg =
        code === 'IMAGE_TOO_LARGE'
          ? t('term.imageTooLarge')
          : code === 'UNSUPPORTED_IMAGE_FORMAT'
            ? t('term.imageUnsupported')
            : code === 'IMAGE_READ_FAILED'
              ? t('term.imageReadFailed')
              : code || t('composer.sendMsgFailed');
      onErrorToast(msg);
    } finally {
      setSendingByPane((prev) => {
        if (!(targetPaneKey in prev)) return prev;
        const next = { ...prev };
        delete next[targetPaneKey];
        return next;
      });
    }
  };

  const handleCancelTurn = async () => {
    const targetPaneKey = activePaneKeyRef.current;
    if (cancellingByPane[targetPaneKey]) return;
    setCancellingByPane((prev) => ({ ...prev, [targetPaneKey]: true }));
    try {
      await api.cancelFeishuTurn(targetPaneKey);
      showFeedback('info', t('feishu.turnStoppedFeedback'), targetPaneKey);
      if (activePaneKeyRef.current === targetPaneKey) {
        await loadTranscript(true);
      }
    } catch (err) {
      onErrorToast(err instanceof Error ? err.message : t('feishu.cancelFailed'));
    } finally {
      setCancellingByPane((prev) => {
        if (!(targetPaneKey in prev)) return prev;
        const next = { ...prev };
        delete next[targetPaneKey];
        return next;
      });
    }
  };

  const toggleApprovalPreview = useCallback((approvalId: string) => {
    setExpandedApprovalPreviews((prev) => ({
      ...prev,
      [approvalId]: !prev[approvalId],
    }));
  }, []);

  const isAnyApprovalActionBusy = useMemo(
    () => Object.keys(busyCardActions).some((k) => k.startsWith(`${pane.key}::approval:`)),
    [busyCardActions, pane.key],
  );
  const isAnyApprovalBatchBusy = Boolean(
    busyCardActions[`${pane.key}::approval:batch:approve`] ||
      busyCardActions[`${pane.key}::approval:batch:cancel`],
  );
  const isAnyQueueActionBusy = useMemo(
    () => Object.keys(busyCardActions).some((k) => k.startsWith(`${pane.key}::queue:`)),
    [busyCardActions, pane.key],
  );
  const isQueueGroupBusy = Boolean(
    busyCardActions[`${pane.key}::queue:steer`] || busyCardActions[`${pane.key}::queue:clear`],
  );

  const getGoalTitle = (g: FeishuGoalItem): string => {
    const kind = (g.taskKind || '').toLowerCase();
    if (kind.includes('reminder')) return t('feishu.goalReminderTitle');
    if (kind.includes('alarm')) return t('feishu.goalAlarmTitle');
    return t('feishu.goalWatchTitle');
  };

  const suggestedSessions = useMemo(() => {
    const set = new Set<string>(['feishu', ...localSessionNames]);
    return Array.from(set);
  }, [localSessionNames]);

  return (
    <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden bg-[var(--bg-canvas)]">
      {/* Compact Session Strip (Antigravity-style metadata + Session Editor + Open in tmux) */}
      <div className="shrink-0 border-b border-[var(--border-panel)] bg-[var(--bg-surface-1)] px-3 py-2 sm:px-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-[11.5px] text-[var(--text-secondary)] tabular-nums">
            <span className="inline-flex items-center gap-1 rounded-md border border-[var(--border-accent)]/35 bg-[var(--bg-accent-tint)] px-2 py-0.5 text-[11px] font-medium text-[var(--color-accent)]">
              <MessageSquare className="h-3 w-3" />
              <span>{t('feishu.streamBadge')}</span>
            </span>
            {meta && (
              <>
                <span
                  className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] px-2 py-0.5 font-mono-code text-[11px]"
                  title={meta.workspacePath}
                >
                  <Folder className="h-3 w-3 opacity-70" />
                  <span>{meta.workspaceName}</span>
                </span>
                <span className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] px-2 py-0.5 font-mono-code text-[11px]">
                  {meta.accountOverride || 'agy'}
                </span>
                {meta.modelOverride && (
                  <span className="hidden rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] px-2 py-0.5 font-mono-code text-[11px] sm:inline-block">
                    {meta.modelOverride}
                  </span>
                )}
              </>
            )}
            {transcript && (
              <span className="text-[11px] text-[var(--text-muted)]">
                {transcript.totalTurns > transcript.turns.length
                  ? t('feishu.recentTurns', { shown: transcript.turns.length, total: transcript.totalTurns })
                  : t('feishu.totalTurns', { total: transcript.totalTurns })}
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => {
                setEditorOpen((v) => !v);
                setTmuxOpen(false);
              }}
              className={clsx(
                'inline-flex h-7 items-center gap-1.5 rounded-lg border px-2.5 text-[11.5px] font-medium whitespace-nowrap transition-all duration-150 active:scale-[0.97]',
                editorOpen
                  ? 'border-[var(--border-accent)] bg-[var(--bg-accent-tint)] text-[var(--color-accent)]'
                  : 'border-[var(--border-panel)] bg-[var(--bg-surface-1)] text-[var(--text-secondary)] hover:border-[var(--border-hover)] hover:text-[var(--text-primary)]',
              )}
            >
              <SlidersHorizontal className="h-3.5 w-3.5" />
              <span>{t('feishu.editSession')}</span>
            </button>

            <button
              type="button"
              onClick={() => {
                setTmuxOpen((v) => !v);
                setEditorOpen(false);
              }}
              className={clsx(
                'inline-flex h-7 items-center gap-1.5 rounded-lg border px-2.5 text-[11.5px] font-medium whitespace-nowrap transition-all duration-150 active:scale-[0.97]',
                tmuxOpen
                  ? 'border-[var(--border-accent)] bg-[var(--bg-accent-tint)] text-[var(--color-accent)]'
                  : 'border-[var(--border-panel)] bg-[var(--bg-surface-1)] text-[var(--text-secondary)] hover:border-[var(--border-hover)] hover:text-[var(--text-primary)]',
              )}
              title={t('feishu.takeoverTmuxTitle')}
            >
              <TerminalSquare className="h-3.5 w-3.5" />
              <span>{isMobile ? t('feishu.takeoverTmuxShort') : t('feishu.takeoverTmux')}</span>
            </button>

            <button
              type="button"
              onClick={() => void loadTranscript(false)}
              disabled={refreshing}
              className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-[var(--border-panel)] bg-[var(--bg-surface-1)] text-[var(--text-muted)] hover:border-[var(--border-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
              title={t('feishu.refreshTranscriptTitle')}
              aria-label={t('feishu.refreshTranscriptAria')}
            >
              <RefreshCw className={clsx('h-3.5 w-3.5', refreshing && 'animate-spin')} />
            </button>
          </div>
        </div>

        {/* Inline Session Settings Editor Drawer */}
        <AnimatePresence initial={false}>
          {editorOpen && meta && (
            <motion.div
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: 'auto', opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              transition={{ duration: 0.16 }}
              className="overflow-hidden"
            >
              <div className="mt-2.5 space-y-3 rounded-xl border border-[var(--border-panel)] bg-[var(--bg-inset)] p-3 text-[12px]">
                <div className="flex items-center justify-between">
                  <div className="font-semibold text-[var(--text-primary)]">
                    {t('feishu.editorTitle')}
                  </div>
                  <button
                    type="button"
                    onClick={() => setEditorOpen(false)}
                    className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    aria-label={t('feishu.closeEditorAria')}
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>

                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
                  <label className="space-y-1">
                    <span className="block text-[11px] font-medium text-[var(--text-secondary)]">
                      {t('feishu.workspace')}
                    </span>
                    <select
                      value={wsDraft}
                      onChange={(e) => setWsDraft(e.target.value)}
                      className="h-8 w-full rounded-md border border-[var(--border-panel)] bg-[var(--bg-surface-1)] px-2 text-[12px] text-[var(--text-primary)] focus:border-[var(--color-accent)] focus:outline-none"
                    >
                      {meta.availableWorkspaces.map((w) => (
                        <option key={w.name} value={w.name}>
                          {w.name} ({shortenPath(w.path)})
                        </option>
                      ))}
                      {!meta.availableWorkspaces.some((w) => w.name === wsDraft) && wsDraft && (
                        <option value={wsDraft}>{wsDraft}</option>
                      )}
                    </select>
                  </label>

                  <label className="space-y-1">
                    <span className="block text-[11px] font-medium text-[var(--text-secondary)]">
                      {t('feishu.account')}
                    </span>
                    <select
                      value={acctDraft}
                      onChange={(e) => setAcctDraft(e.target.value)}
                      className="h-8 w-full rounded-md border border-[var(--border-panel)] bg-[var(--bg-surface-1)] px-2 text-[12px] text-[var(--text-primary)] focus:border-[var(--color-accent)] focus:outline-none"
                    >
                      <option value="">{t('feishu.accountDefault')}</option>
                      {meta.availableAccounts
                        .filter((a) => a !== 'agy')
                        .map((a) => (
                          <option key={a} value={a}>
                            {a}
                          </option>
                        ))}
                    </select>
                  </label>

                  <label className="space-y-1">
                    <span className="block text-[11px] font-medium text-[var(--text-secondary)]">
                      {t('feishu.autoApprove')}
                    </span>
                    <select
                      value={autoApproveDraft}
                      onChange={(e) => setAutoApproveDraft(e.target.value)}
                      className="h-8 w-full rounded-md border border-[var(--border-panel)] bg-[var(--bg-surface-1)] px-2 text-[12px] text-[var(--text-primary)] focus:border-[var(--color-accent)] focus:outline-none"
                    >
                      <option value="">{t('feishu.autoApproveGlobal')}</option>
                      <option value="off">{t('feishu.autoApproveNone')}</option>
                      <option value="move">{t('feishu.autoApproveMove')}</option>
                      <option value="all">{t('feishu.autoApproveAll')}</option>
                      {autoApproveDraft &&
                        !['off', 'move', 'all'].includes(autoApproveDraft) && (
                          <option value={autoApproveDraft}>{autoApproveDraft}</option>
                        )}
                    </select>
                  </label>

                  <label className="space-y-1">
                    <span className="block text-[11px] font-medium text-[var(--text-secondary)]">
                      {t('feishu.docAlias')}
                    </span>
                    <input
                      type="text"
                      value={docAliasDraft}
                      onChange={(e) => setDocAliasDraft(e.target.value)}
                      placeholder={t('feishu.docAliasPlaceholder')}
                      className="h-8 w-full rounded-md border border-[var(--border-panel)] bg-[var(--bg-surface-1)] px-2.5 text-[12px] text-[var(--text-primary)] focus:border-[var(--color-accent)] focus:outline-none"
                    />
                  </label>
                </div>

                <div className="space-y-1.5">
                  <span className="block text-[11px] font-medium text-[var(--text-secondary)]">
                    {t('feishu.modelOverride')}
                  </span>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <input
                      type="text"
                      value={modelDraft}
                      onChange={(e) => setModelDraft(e.target.value)}
                      placeholder={t('feishu.modelPlaceholder')}
                      className="h-8 min-w-[220px] flex-1 rounded-md border border-[var(--border-panel)] bg-[var(--bg-surface-1)] px-2.5 font-mono-code text-[12px] text-[var(--text-primary)] focus:border-[var(--color-accent)] focus:outline-none"
                    />
                    {MODEL_PRESETS.map((p) => {
                      const presetLabel = p.label ?? t('common.default');
                      return (
                        <button
                          key={p.value || 'default'}
                          type="button"
                          onClick={() => setModelDraft(p.value)}
                          className={clsx(
                            'h-7 rounded-md border px-2 text-[11px]',
                            modelDraft === p.value
                              ? 'border-[var(--border-accent)] bg-[var(--bg-accent-tint)] text-[var(--color-accent)]'
                              : 'border-[var(--border-subtle)] bg-[var(--bg-surface-1)] text-[var(--text-secondary)] hover:border-[var(--border-hover)]',
                          )}
                        >
                          {presetLabel}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)]/70 pt-2.5">
                  <div className="flex items-center gap-2">
                    {!resetConfirm ? (
                      <button
                        type="button"
                        onClick={() => setResetConfirm(true)}
                        className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface-1)] px-2.5 text-[11.5px] text-[var(--text-secondary)] hover:border-[var(--border-error)] hover:text-[var(--color-error)]"
                      >
                        <RotateCcw className="h-3 w-3" />
                        <span>{t('feishu.resetContext')}</span>
                      </button>
                    ) : (
                      <div className="inline-flex items-center gap-1.5">
                        <span className="text-[11px] text-[var(--color-error)]">
                          {t('feishu.resetConfirmPrompt')}
                        </span>
                        <button
                          type="button"
                          disabled={savingSession}
                          onClick={() => void handleSaveSession(true)}
                          className="h-7 rounded-md bg-[var(--color-error)] px-2.5 text-[11px] font-medium text-white hover:opacity-90 disabled:opacity-50"
                        >
                          {t('feishu.resetConfirmBtn')}
                        </button>
                        <button
                          type="button"
                          onClick={() => setResetConfirm(false)}
                          className="h-7 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface-1)] px-2 text-[11px] text-[var(--text-secondary)]"
                        >
                          {t('common.cancel')}
                        </button>
                      </div>
                    )}
                  </div>

                  <div className="flex items-center gap-2">
                    {savedNotice && (
                      <span className="inline-flex items-center gap-1 text-[11.5px] text-[var(--color-completed)]">
                        <Check className="h-3.5 w-3.5" />
                        <span>{t('feishu.saved')}</span>
                      </span>
                    )}
                    <button
                      type="button"
                      disabled={savingSession}
                      onClick={() => void handleSaveSession(false)}
                      className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-[var(--color-accent)] px-3.5 text-[12px] font-medium text-[var(--color-accent-fg)] hover:bg-[var(--color-accent-hover)] disabled:opacity-50"
                    >
                      {savingSession && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                      <span>{t('feishu.saveSessionBtn')}</span>
                    </button>
                  </div>
                </div>
              </div>
            </motion.div>
          )}
        </AnimatePresence>

        {/* Inline Open-in-Tmux Picker */}
        <AnimatePresence initial={false}>
          {tmuxOpen && (
            <motion.div
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: 'auto', opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              transition={{ duration: 0.16 }}
              className="overflow-hidden"
            >
              <div className="mt-2.5 flex flex-wrap items-end gap-2.5 rounded-xl border border-[var(--border-panel)] bg-[var(--bg-inset)] p-3 text-[12px]">
                <label className="min-w-[160px] flex-1 space-y-1">
                  <span className="block text-[11px] font-medium text-[var(--text-secondary)]">
                    {t('feishu.targetTmuxSession')}
                  </span>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <input
                      type="text"
                      value={tmuxSessionDraft}
                      onChange={(e) => setTmuxSessionDraft(e.target.value)}
                      placeholder="feishu"
                      className="h-8 min-w-[120px] flex-1 rounded-md border border-[var(--border-panel)] bg-[var(--bg-surface-1)] px-2.5 font-mono-code text-[12px] text-[var(--text-primary)] focus:border-[var(--color-accent)] focus:outline-none"
                    />
                    {suggestedSessions.slice(0, 6).map((s) => (
                      <button
                        key={s}
                        type="button"
                        onClick={() => setTmuxSessionDraft(s)}
                        className={clsx(
                          'h-7 rounded border px-2 font-mono-code text-[11px]',
                          tmuxSessionDraft === s
                            ? 'border-[var(--border-accent)] bg-[var(--bg-accent-tint)] text-[var(--color-accent)]'
                            : 'border-[var(--border-subtle)] bg-[var(--bg-surface-1)] text-[var(--text-secondary)] hover:border-[var(--border-hover)]',
                        )}
                      >
                        {s}
                      </button>
                    ))}
                  </div>
                </label>

                <label className="w-full space-y-1 sm:w-44">
                  <span className="block text-[11px] font-medium text-[var(--text-secondary)]">
                    {t('newWin.windowLabel')}
                  </span>
                  <input
                    type="text"
                    value={tmuxWindowDraft}
                    onChange={(e) => setTmuxWindowDraft(e.target.value)}
                    placeholder={t('feishu.autoName')}
                    className="h-8 w-full rounded-md border border-[var(--border-panel)] bg-[var(--bg-surface-1)] px-2.5 text-[12px] text-[var(--text-primary)] focus:border-[var(--color-accent)] focus:outline-none"
                  />
                </label>

                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={openingTmux}
                    onClick={() => void handleOpenInTmux()}
                    className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-[var(--color-accent)] px-3.5 text-[12px] font-medium text-[var(--color-accent-fg)] hover:bg-[var(--color-accent-hover)] disabled:opacity-50"
                  >
                    {openingTmux ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <TerminalSquare className="h-3.5 w-3.5" />
                    )}
                    <span>{t('feishu.takeoverNow')}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setTmuxOpen(false)}
                    className="h-8 rounded-lg border border-[var(--border-panel)] bg-[var(--bg-surface-1)] px-2.5 text-[12px] text-[var(--text-secondary)]"
                  >
                    {t('common.cancel')}
                  </button>
                </div>
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </div>

      {/* Scrollable Antigravity Conversation Timeline + Floating Controls */}
      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        {/* In-View Non-Error Action Feedback Toast */}
        <AnimatePresence>
          {actionFeedback && actionFeedback.paneKey === pane.key && (
            <motion.div
              key={actionFeedback.id}
              role="status"
              aria-live="polite"
              data-feishu-feedback-toast={actionFeedback.type}
              initial={{ opacity: 0, y: -8, scale: 0.97 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: -6, scale: 0.97 }}
              transition={{ duration: 0.16 }}
              className={clsx(
                'absolute top-3 right-3 z-20 flex max-w-[min(420px,calc(100%-24px))] items-center gap-2 rounded-lg border bg-[var(--bg-surface-1)]/95 px-3 py-2 text-[12px] backdrop-blur-sm sm:right-5',
                actionFeedback.type === 'success'
                  ? 'border-[var(--border-completed)] text-[var(--color-completed)]'
                  : actionFeedback.type === 'warning'
                    ? 'border-[var(--border-attention)] text-[var(--color-attention)]'
                    : 'border-[var(--border-running)] text-[var(--color-running)]',
              )}
              style={{ boxShadow: 'var(--shadow-floating)' }}
            >
              {actionFeedback.type === 'success' ? (
                <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
              ) : actionFeedback.type === 'warning' ? (
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
              ) : (
                <Info className="h-3.5 w-3.5 shrink-0" />
              )}
              <span className="min-w-0 flex-1 break-words font-medium text-[var(--text-primary)]">
                {actionFeedback.message}
              </span>
              <button
                type="button"
                onClick={clearFeedback}
                aria-label={t('feishu.dismissFeedbackAria')}
                className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <X className="h-3 w-3" />
              </button>
            </motion.div>
          )}
        </AnimatePresence>

        <div
          ref={scrollRef}
          onScroll={handleScroll}
          className="min-h-0 flex-1 overflow-y-auto px-3 py-4 sm:px-6"
        >
          <div className="mx-auto max-w-4xl space-y-5">
            {/* Pending Feishu High-Risk Approval Card (Interactive) */}
            {pendingApprovals.length > 0 && (
              <section
                data-feishu-approval-card="true"
                className="overflow-hidden rounded-xl border border-[var(--border-attention)]/75 bg-[var(--bg-surface-1)] shadow-xs"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-attention)]/40 bg-[var(--bg-attention-tint)]/75 px-3.5 py-2">
                  <div className="flex min-w-0 items-center gap-2 text-[12.5px] font-semibold text-[var(--color-attention)]">
                    <AlertTriangle className="h-4 w-4 shrink-0" />
                    <span className="truncate">
                      {t('feishu.pendingApprovals', { count: pendingApprovals.length })}
                    </span>
                  </div>

                  {pendingApprovals.length >= 2 && (
                    <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        disabled={isAnyApprovalActionBusy}
                        data-feishu-approval-batch-approve="true"
                        onClick={() =>
                          void handleCardAction('approval:batch:approve', {
                            kind: 'approval_batch',
                            action: 'approve_batch',
                            approvalIds: pendingApprovals.map((a) => a.approvalId),
                          })
                        }
                        className="inline-flex h-7 items-center gap-1 rounded-md bg-[var(--color-completed)] px-2.5 text-[11.5px] font-medium text-white transition-all hover:opacity-90 active:scale-[0.97] disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        {busyCardActions[`${pane.key}::approval:batch:approve`] ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : (
                          <Check className="h-3 w-3" />
                        )}
                        <span>
                          {t('feishu.approvalBatchApproveBtn', { count: pendingApprovals.length })}
                        </span>
                      </button>
                      <button
                        type="button"
                        disabled={isAnyApprovalActionBusy}
                        data-feishu-approval-batch-cancel="true"
                        onClick={() =>
                          void handleCardAction('approval:batch:cancel', {
                            kind: 'approval_batch',
                            action: 'cancel_batch',
                            approvalIds: pendingApprovals.map((a) => a.approvalId),
                          })
                        }
                        className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--border-panel)] bg-[var(--bg-surface-1)] px-2.5 text-[11.5px] font-medium text-[var(--text-secondary)] transition-all hover:border-[var(--border-error)] hover:bg-[var(--bg-error-tint)] hover:text-[var(--color-error)] active:scale-[0.97] disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        {busyCardActions[`${pane.key}::approval:batch:cancel`] ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : (
                          <X className="h-3 w-3" />
                        )}
                        <span>{t('feishu.approvalBatchCancelBtn')}</span>
                      </button>
                    </div>
                  )}
                </div>

                <div className="divide-y divide-[var(--border-subtle)]/80">
                  {pendingApprovals.map((ap) => {
                    const approveKey = `approval:approve:${ap.approvalId}`;
                    const cancelKey = `approval:cancel:${ap.approvalId}`;
                    const approving = Boolean(busyCardActions[`${pane.key}::${approveKey}`]);
                    const cancellingItem = Boolean(busyCardActions[`${pane.key}::${cancelKey}`]);
                    const itemBusy = approving || cancellingItem || isAnyApprovalBatchBusy;
                    const hasPreview = Boolean(
                      ap.previewBefore?.trim() || ap.previewAfter?.trim(),
                    );
                    const previewOpen = Boolean(expandedApprovalPreviews[ap.approvalId]);

                    return (
                      <div
                        key={ap.approvalId}
                        data-feishu-approval-item={ap.approvalId}
                        className="px-3.5 py-2.5 text-[12px]"
                      >
                        <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                          <div className="min-w-0 flex-1 space-y-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="font-medium text-[var(--text-primary)]">
                                {ap.summary}
                              </span>
                              {ap.actionType && (
                                <span className="rounded bg-[var(--bg-surface-2)] px-1.5 py-0.5 font-mono-code text-[10px] text-[var(--text-muted)]">
                                  {ap.actionType}
                                </span>
                              )}
                            </div>

                            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px] text-[var(--text-muted)]">
                              <span>
                                {t('feishu.approvalDocLabel', { doc: ap.docLabel || '—' })}
                              </span>
                              <span className="font-mono-code text-[10.5px] opacity-85">
                                {ap.approvalId}
                              </span>
                              {hasPreview && (
                                <button
                                  type="button"
                                  data-feishu-approval-preview-toggle={ap.approvalId}
                                  onClick={() => toggleApprovalPreview(ap.approvalId)}
                                  className="inline-flex items-center gap-0.5 font-medium text-[var(--color-accent)] hover:underline"
                                >
                                  {previewOpen ? (
                                    <ChevronDown className="h-3 w-3" />
                                  ) : (
                                    <ChevronRight className="h-3 w-3" />
                                  )}
                                  <span>
                                    {previewOpen
                                      ? t('feishu.approvalHidePreview')
                                      : t('feishu.approvalShowPreview')}
                                  </span>
                                </button>
                              )}
                            </div>
                          </div>

                          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                            <button
                              type="button"
                              disabled={itemBusy}
                              data-feishu-approval-approve={ap.approvalId}
                              onClick={() =>
                                void handleCardAction(approveKey, {
                                  kind: 'approval',
                                  action: 'approve',
                                  approvalId: ap.approvalId,
                                })
                              }
                              className="inline-flex h-7 items-center gap-1 rounded-md bg-[var(--color-completed)] px-2.5 text-[11.5px] font-medium text-white transition-all hover:opacity-90 active:scale-[0.97] disabled:cursor-not-allowed disabled:opacity-50"
                            >
                              {approving ? (
                                <Loader2 className="h-3 w-3 animate-spin" />
                              ) : (
                                <Check className="h-3 w-3" />
                              )}
                              <span>{t('feishu.approvalApproveBtn')}</span>
                            </button>
                            <button
                              type="button"
                              disabled={itemBusy}
                              data-feishu-approval-cancel={ap.approvalId}
                              onClick={() =>
                                void handleCardAction(cancelKey, {
                                  kind: 'approval',
                                  action: 'cancel',
                                  approvalId: ap.approvalId,
                                })
                              }
                              className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--border-panel)] bg-[var(--bg-surface-1)] px-2.5 text-[11.5px] font-medium text-[var(--text-secondary)] transition-all hover:border-[var(--border-error)] hover:bg-[var(--bg-error-tint)] hover:text-[var(--color-error)] active:scale-[0.97] disabled:cursor-not-allowed disabled:opacity-50"
                            >
                              {cancellingItem ? (
                                <Loader2 className="h-3 w-3 animate-spin" />
                              ) : (
                                <X className="h-3 w-3" />
                              )}
                              <span>{t('feishu.approvalCancelBtn')}</span>
                            </button>
                          </div>
                        </div>

                        <AnimatePresence initial={false}>
                          {hasPreview && previewOpen && (
                            <motion.div
                              initial={{ height: 0, opacity: 0 }}
                              animate={{ height: 'auto', opacity: 1 }}
                              exit={{ height: 0, opacity: 0 }}
                              transition={{ duration: 0.15 }}
                              className="overflow-hidden"
                            >
                              <div
                                className={clsx(
                                  'mt-2 grid gap-2 pt-1',
                                  ap.previewBefore?.trim() && ap.previewAfter?.trim()
                                    ? 'grid-cols-1 sm:grid-cols-2'
                                    : 'grid-cols-1',
                                )}
                              >
                                {ap.previewBefore?.trim() && (
                                  <div className="overflow-hidden rounded-lg border border-[var(--border-error)]/40 bg-[var(--bg-inset)]">
                                    <div className="border-b border-[var(--border-error)]/25 bg-[var(--bg-error-tint)]/55 px-2.5 py-1 text-[10.5px] font-semibold text-[var(--color-error)]">
                                      {t('feishu.approvalPreviewBefore')}
                                    </div>
                                    <pre className="m-0 max-h-36 overflow-auto whitespace-pre-wrap break-words px-2.5 py-2 font-mono-code text-[11px] leading-relaxed text-[var(--text-secondary)]">
                                      {ap.previewBefore}
                                    </pre>
                                  </div>
                                )}
                                {ap.previewAfter?.trim() && (
                                  <div className="overflow-hidden rounded-lg border border-[var(--border-completed)]/40 bg-[var(--bg-inset)]">
                                    <div className="border-b border-[var(--border-completed)]/25 bg-[var(--bg-completed-tint)]/55 px-2.5 py-1 text-[10.5px] font-semibold text-[var(--color-completed)]">
                                      {t('feishu.approvalPreviewAfter')}
                                    </div>
                                    <pre className="m-0 max-h-36 overflow-auto whitespace-pre-wrap break-words px-2.5 py-2 font-mono-code text-[11px] leading-relaxed text-[var(--text-primary)]">
                                      {ap.previewAfter}
                                    </pre>
                                  </div>
                                )}
                              </div>
                            </motion.div>
                          )}
                        </AnimatePresence>
                      </div>
                    );
                  })}
                </div>
              </section>
            )}

            {/* Active & Paused Feishu /goal, Alarm & Reminder Cards (Interactive) */}
            {activeGoals.length > 0 && (
              <section
                data-feishu-goals-card="true"
                className="overflow-hidden rounded-xl border border-[var(--border-monitoring)]/55 bg-[var(--bg-surface-1)] shadow-xs"
              >
                <div className="divide-y divide-[var(--border-subtle)]/80">
                  {activeGoals.map((g) => {
                    const isPaused = g.status === 'paused';
                    const isScheduledKind =
                      g.taskKind.toLowerCase().includes('alarm') ||
                      g.taskKind.toLowerCase().includes('reminder');
                    const nowKey = `goal:goal_now:${g.goalId}`;
                    const pauseKey = `goal:goal_pause:${g.goalId}`;
                    const resumeKey = `goal:goal_resume:${g.goalId}`;
                    const stopKey = `goal:goal_stop:${g.goalId}`;
                    const busyNow = Boolean(busyCardActions[`${pane.key}::${nowKey}`]);
                    const busyPause = Boolean(busyCardActions[`${pane.key}::${pauseKey}`]);
                    const busyResume = Boolean(busyCardActions[`${pane.key}::${resumeKey}`]);
                    const busyStop = Boolean(busyCardActions[`${pane.key}::${stopKey}`]);
                    const goalBusy = busyNow || busyPause || busyResume || busyStop;

                    return (
                      <div
                        key={g.goalId}
                        data-feishu-goal-item={g.goalId}
                        data-feishu-goal-status={g.status}
                        className={clsx(
                          'flex flex-col gap-2.5 px-3.5 py-2.5 text-[12px] sm:flex-row sm:items-start sm:justify-between',
                          isPaused
                            ? 'bg-[var(--bg-surface-2)]/35'
                            : 'bg-[var(--bg-monitoring-tint)]/20',
                        )}
                      >
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Clock
                              className={clsx(
                                'h-3.5 w-3.5 shrink-0',
                                isPaused
                                  ? 'text-[var(--color-attention)]'
                                  : 'text-[var(--color-monitoring)]',
                              )}
                            />
                            <span
                              className={clsx(
                                'font-semibold',
                                isPaused
                                  ? 'text-[var(--text-secondary)]'
                                  : 'text-[var(--color-monitoring)]',
                              )}
                            >
                              {getGoalTitle(g)}
                            </span>
                            <span
                              className={clsx(
                                'inline-flex items-center rounded-full border px-1.5 py-0.5 text-[10px] font-medium leading-none',
                                isPaused
                                  ? 'border-[var(--border-attention)]/60 bg-[var(--bg-attention-tint)] text-[var(--color-attention)]'
                                  : 'border-[var(--border-monitoring)]/50 bg-[var(--bg-monitoring-tint)] text-[var(--color-monitoring)]',
                              )}
                            >
                              {isPaused
                                ? t('feishu.goalStatusPaused')
                                : isScheduledKind
                                  ? t('feishu.goalStatusScheduled')
                                  : t('feishu.goalStatusWatching')}
                            </span>
                            <span className="text-[11px] text-[var(--text-muted)] tabular-nums">
                              {t('feishu.goalRunsCount', {
                                count: `${g.iterationCount}${g.maxIterations > 0 ? `/${g.maxIterations}` : ''}`,
                              })}
                            </span>
                            {!isPaused && g.nextRunAt && (
                              <span className="rounded bg-[var(--bg-surface-2)] px-1.5 py-0.5 font-mono-code text-[10.5px] text-[var(--text-muted)] tabular-nums">
                                {t('feishu.nextRun', {
                                  time: new Date(g.nextRunAt).toLocaleTimeString([], {
                                    hour: '2-digit',
                                    minute: '2-digit',
                                  }),
                                })}
                              </span>
                            )}
                          </div>

                          <div
                            className={clsx(
                              'line-clamp-2 text-[11.5px] leading-snug',
                              isPaused
                                ? 'text-[var(--text-muted)]'
                                : 'text-[var(--text-secondary)]',
                            )}
                          >
                            {g.lastSummary || g.goalPrompt}
                          </div>

                          {g.lastNote && g.lastNote.trim() && (
                            <div className="line-clamp-2 text-[11px] text-[var(--text-muted)]">
                              <span className="font-medium opacity-80">
                                {t('feishu.goalNotePrefix')}
                              </span>
                              <span>{g.lastNote.trim()}</span>
                            </div>
                          )}
                        </div>

                        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                          {isPaused ? (
                            <button
                              type="button"
                              disabled={goalBusy}
                              data-feishu-goal-action="goal_resume"
                              onClick={() =>
                                void handleCardAction(resumeKey, {
                                  kind: 'goal',
                                  action: 'goal_resume',
                                  goalId: g.goalId,
                                })
                              }
                              className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--border-completed)]/65 bg-[var(--bg-completed-tint)] px-2.5 text-[11.5px] font-medium text-[var(--color-completed)] transition-all hover:bg-[var(--color-completed)] hover:text-white active:scale-[0.97] disabled:cursor-not-allowed disabled:opacity-50"
                            >
                              {busyResume ? (
                                <Loader2 className="h-3 w-3 animate-spin" />
                              ) : (
                                <Play className="h-3 w-3 fill-current" />
                              )}
                              <span>{t('feishu.goalResumeBtn')}</span>
                            </button>
                          ) : (
                            <>
                              <button
                                type="button"
                                disabled={goalBusy}
                                data-feishu-goal-action="goal_now"
                                onClick={() =>
                                  void handleCardAction(nowKey, {
                                    kind: 'goal',
                                    action: 'goal_now',
                                    goalId: g.goalId,
                                  })
                                }
                                className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--border-accent)]/55 bg-[var(--bg-accent-tint)] px-2.5 text-[11.5px] font-medium text-[var(--color-accent)] transition-all hover:bg-[var(--color-accent)] hover:text-[var(--color-accent-fg)] active:scale-[0.97] disabled:cursor-not-allowed disabled:opacity-50"
                              >
                                {busyNow ? (
                                  <Loader2 className="h-3 w-3 animate-spin" />
                                ) : (
                                  <RefreshCw className="h-3 w-3" />
                                )}
                                <span>{t('feishu.goalNowBtn')}</span>
                              </button>
                              <button
                                type="button"
                                disabled={goalBusy}
                                data-feishu-goal-action="goal_pause"
                                onClick={() =>
                                  void handleCardAction(pauseKey, {
                                    kind: 'goal',
                                    action: 'goal_pause',
                                    goalId: g.goalId,
                                  })
                                }
                                className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--border-panel)] bg-[var(--bg-surface-1)] px-2.5 text-[11.5px] font-medium text-[var(--text-secondary)] transition-all hover:border-[var(--border-attention)] hover:bg-[var(--bg-attention-tint)] hover:text-[var(--color-attention)] active:scale-[0.97] disabled:cursor-not-allowed disabled:opacity-50"
                              >
                                {busyPause ? (
                                  <Loader2 className="h-3 w-3 animate-spin" />
                                ) : (
                                  <Pause className="h-3 w-3" />
                                )}
                                <span>{t('feishu.goalPauseBtn')}</span>
                              </button>
                            </>
                          )}
                          <button
                            type="button"
                            disabled={goalBusy}
                            data-feishu-goal-action="goal_stop"
                            onClick={() =>
                              void handleCardAction(stopKey, {
                                kind: 'goal',
                                action: 'goal_stop',
                                goalId: g.goalId,
                              })
                            }
                            className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--border-panel)] bg-[var(--bg-surface-1)] px-2.5 text-[11.5px] font-medium text-[var(--text-secondary)] transition-all hover:border-[var(--border-error)] hover:bg-[var(--bg-error-tint)] hover:text-[var(--color-error)] active:scale-[0.97] disabled:cursor-not-allowed disabled:opacity-50"
                          >
                            {busyStop ? (
                              <Loader2 className="h-3 w-3 animate-spin" />
                            ) : (
                              <Square className="h-2.5 w-2.5 fill-current" />
                            )}
                            <span>{t('feishu.goalStopBtn')}</span>
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>
            )}

            {/* Main Turns */}
            {loading && !transcript ? (
              <div className="flex flex-col items-center justify-center py-16 text-[var(--text-muted)]">
                <Loader2 className="h-5 w-5 animate-spin text-[var(--color-accent)]" />
                <div className="mt-2.5 text-[12.5px]">{t('feishu.loadingTranscript')}</div>
              </div>
            ) : !transcript || transcript.turns.length === 0 ? (
              <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-[var(--border-panel)] bg-[var(--bg-surface-1)]/50 px-6 py-14 text-center">
                <MessageSquare className="h-7 w-7 text-[var(--text-muted)] opacity-65" />
                <div className="mt-2.5 text-[13.5px] font-medium text-[var(--text-primary)]">
                  {t('feishu.emptyTitle')}
                </div>
                <p className="mt-1 max-w-md text-[12px] text-[var(--text-secondary)]">
                  {t('feishu.emptyHint')}
                </p>
              </div>
            ) : (
              transcript.turns.map((turn, idx) => (
                <TurnCard
                  key={`${turn.turnIndex}-${turn.stepIndex}`}
                  turn={turn}
                  isLatest={idx === transcript.turns.length - 1}
                />
              ))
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
              className="absolute right-4 bottom-3 z-10 inline-flex h-[34px] w-[34px] items-center justify-center rounded-full border border-[var(--border-hover)] bg-[var(--bg-elevated)]/90 text-[var(--text-primary)] backdrop-blur-sm transition-colors hover:border-[var(--color-accent)] hover:bg-[var(--bg-elevated)] hover:text-[var(--color-accent)]"
              style={{ boxShadow: 'var(--shadow-floating)' }}
            >
              <ArrowDown className="h-4 w-4" strokeWidth={2.1} aria-hidden="true" />
            </motion.button>
          )}
        </AnimatePresence>
      </div>

      {/* Bottom Direct Composer + Queued Messages Card */}
      <div className="shrink-0 border-t border-[var(--border-panel)] bg-[var(--bg-surface-1)] px-3 py-2.5 sm:px-5">
        <div className="mx-auto max-w-4xl">
          {/* Queued Messages Card (📥 待执行队列) */}
          <AnimatePresence initial={false}>
            {queuedMessages.length > 0 && (
              <motion.section
                key="feishu-queue-card"
                data-feishu-queue-card="true"
                initial={{ opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: 4 }}
                transition={{ duration: 0.16 }}
                className="mb-2 overflow-hidden rounded-xl border border-[var(--border-accent)]/45 bg-[var(--bg-surface-2)]/70"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)]/80 bg-[var(--bg-accent-tint)]/45 px-3 py-1.5">
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-[11.5px]">
                    <Inbox className="h-3.5 w-3.5 shrink-0 text-[var(--color-accent)]" />
                    <span className="font-semibold text-[var(--text-primary)] tabular-nums">
                      {t('feishu.queueTitle', { count: queuedMessages.length })}
                    </span>
                    {meta?.queueMergeEnabled && queuedMessages.length >= 2 && (
                      <span className="rounded bg-[var(--bg-surface-1)]/85 px-1.5 py-0.5 text-[10.5px] text-[var(--text-muted)]">
                        {t('feishu.queueMergeHint')}
                      </span>
                    )}
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    {meta?.canSteerQueue && (
                      <button
                        type="button"
                        disabled={isAnyQueueActionBusy}
                        data-feishu-queue-steer="true"
                        title={t('feishu.queueSteerTitle')}
                        onClick={() =>
                          void handleCardAction('queue:steer', {
                            kind: 'queue',
                            action: 'queue_steer',
                          })
                        }
                        className="inline-flex h-6 items-center gap-1 rounded-md border border-[var(--border-attention)]/70 bg-[var(--bg-attention-tint)] px-2 text-[11px] font-medium text-[var(--color-attention)] transition-all hover:bg-[var(--color-attention)] hover:text-white active:scale-[0.97] disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        {busyCardActions[`${pane.key}::queue:steer`] ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : (
                          <Zap className="h-3 w-3" />
                        )}
                        <span>{t('feishu.queueSteerBtn')}</span>
                      </button>
                    )}

                    <button
                      type="button"
                      disabled={isAnyQueueActionBusy}
                      data-feishu-queue-clear="true"
                      title={t('feishu.queueClearTitle')}
                      onClick={() =>
                        void handleCardAction('queue:clear', {
                          kind: 'queue',
                          action: 'queue_clear',
                        })
                      }
                      className="inline-flex h-6 items-center gap-1 rounded-md border border-[var(--border-panel)] bg-[var(--bg-surface-1)] px-2 text-[11px] font-medium text-[var(--text-secondary)] transition-all hover:border-[var(--border-error)] hover:bg-[var(--bg-error-tint)] hover:text-[var(--color-error)] active:scale-[0.97] disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {busyCardActions[`${pane.key}::queue:clear`] ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <Trash2 className="h-3 w-3" />
                      )}
                      <span>{t('feishu.queueClearBtn')}</span>
                    </button>
                  </div>
                </div>

                <div className="max-h-32 divide-y divide-[var(--border-subtle)]/55 overflow-y-auto px-3 py-0.5">
                  {queuedMessages.map((item, idx) => {
                    const removeKey = `queue:remove:${item.id}`;
                    const removing = Boolean(busyCardActions[`${pane.key}::${removeKey}`]);
                    return (
                      <div
                        key={item.id}
                        data-feishu-queue-item={item.id}
                        className="flex items-start gap-2 py-1.5 text-[12px]"
                      >
                        <span className="shrink-0 font-mono-code text-[11px] font-semibold text-[var(--color-accent)] tabular-nums">
                          [{idx + 1}]
                        </span>
                        <span className="min-w-0 flex-1 line-clamp-2 whitespace-pre-wrap break-words text-[var(--text-primary)]">
                          {item.text}
                        </span>
                        {item.source === 'feishu' && (
                          <span className="shrink-0 rounded bg-[var(--bg-surface-1)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                            {t('feishu.queueSourceFeishu')}
                          </span>
                        )}
                        {item.removable && (
                          <button
                            type="button"
                            disabled={isQueueGroupBusy || removing}
                            data-feishu-queue-remove={item.id}
                            onClick={() =>
                              void handleCardAction(removeKey, {
                                kind: 'queue',
                                action: 'queue_remove',
                                itemId: item.id,
                              })
                            }
                            title={t('feishu.queueRemoveItemTitle')}
                            aria-label={t('feishu.queueRemoveItemAria', { index: idx + 1 })}
                            className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-error-tint)] hover:text-[var(--color-error)] disabled:cursor-not-allowed disabled:opacity-40"
                          >
                            {removing ? (
                              <Loader2 className="h-3 w-3 animate-spin" />
                            ) : (
                              <X className="h-3 w-3" />
                            )}
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              </motion.section>
            )}
          </AnimatePresence>

          {/* Non-blocking Running Hint */}
          {isRunning && (
            <div
              data-feishu-running-hint="true"
              className="mb-1.5 flex items-center gap-1.5 px-1 text-[11.5px] text-[var(--color-running)]"
            >
              <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
              <span className="truncate">{t('feishu.runningQueueHint')}</span>
            </div>
          )}

          {pendingImages.length > 0 && (
            <div className="mb-2 flex flex-wrap items-center gap-2">
              {pendingImages.map((img) => (
                <div
                  key={img.id}
                  className="group relative h-14 w-14 overflow-hidden rounded-lg border border-[var(--border-panel)] bg-[var(--bg-inset)]"
                >
                  <img
                    src={img.previewUrl}
                    alt={img.name}
                    className="h-full w-full object-cover"
                  />
                  <button
                    type="button"
                    disabled={sending}
                    onClick={() => removePendingImage(img.id)}
                    aria-label={t('feishu.removeImageAria', { name: img.name })}
                    className="absolute top-0.5 right-0.5 flex h-5 w-5 items-center justify-center rounded-full bg-black/70 text-white transition-opacity hover:bg-black/90 disabled:opacity-40"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              ))}
            </div>
          )}

          <div className="flex items-end gap-1.5 rounded-[22px] border border-[var(--border-panel)] bg-[var(--bg-inset)] p-[6px] transition-colors focus-within:border-[var(--color-accent)]">
            {isMobile && (
              <>
                <input
                  ref={imageInputRef}
                  type="file"
                  accept="image/*"
                  multiple
                  aria-hidden="true"
                  tabIndex={-1}
                  data-feishu-image-input="true"
                  onChange={(e) => {
                    const files = Array.from(e.target.files ?? []);
                    e.target.value = '';
                    if (files.length > 0) {
                      appendPendingImageFiles(files);
                    }
                  }}
                  className="sr-only"
                />
                <button
                  type="button"
                  disabled={sending}
                  onClick={() => {
                    if (imageInputRef.current) {
                      imageInputRef.current.value = '';
                      imageInputRef.current.click();
                    }
                  }}
                  data-feishu-upload-image="true"
                  title={t('feishu.uploadImageTitle')}
                  aria-label={t('feishu.uploadImageAria')}
                  className="inline-flex h-[32px] w-[32px] shrink-0 items-center justify-center rounded-full border border-transparent text-[var(--text-secondary)] transition-colors hover:border-[var(--border-subtle)] hover:bg-[var(--bg-surface-2)] hover:text-[var(--text-primary)] active:scale-[0.94] disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <ImagePlus className="h-4 w-4" />
                </button>
              </>
            )}

            <textarea
              ref={textareaRef}
              rows={1}
              value={draft}
              onChange={(e) => handleDraftChange(e.target.value)}
              readOnly={sending}
              onPaste={(e) => {
                const items = Array.from(e.clipboardData?.items ?? []);
                const pastedImages: File[] = [];
                for (const item of items) {
                  if (item.kind === 'file' && item.type.startsWith('image/')) {
                    const f = item.getAsFile();
                    if (f) pastedImages.push(f);
                  }
                }
                if (pastedImages.length > 0) {
                  e.preventDefault();
                  appendPendingImageFiles(pastedImages);
                }
              }}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  void handleSend();
                }
              }}
              placeholder={
                pendingImages.length > 0
                  ? isMobile
                    ? t('feishu.placeholderWithImagesMobile')
                    : t('feishu.placeholderWithImages')
                  : isRunning
                    ? isMobile
                      ? t('feishu.placeholderActiveMobile')
                      : t('feishu.placeholderActive')
                    : isMobile
                      ? t('feishu.placeholderDefaultMobile')
                      : t('feishu.placeholderDefault')
              }
              className={clsx(
                'no-scrollbar block max-h-[160px] min-h-[32px] flex-1 resize-none overflow-y-hidden bg-transparent py-[6px] text-[13px] leading-[20px] text-[var(--text-primary)] placeholder:truncate placeholder:text-[var(--text-muted)] focus:outline-none',
                !draft && 'whitespace-nowrap overflow-x-hidden',
                sending && 'opacity-70',
                isMobile ? 'px-1.5' : 'pr-1.5 pl-3',
              )}
            />

            <div className="flex shrink-0 items-center gap-1.5">
              {canStopTurn && (
                <button
                  type="button"
                  disabled={cancelling}
                  data-feishu-stop-btn="true"
                  onClick={() => void handleCancelTurn()}
                  className="inline-flex h-[32px] w-[32px] shrink-0 items-center justify-center rounded-full border border-[var(--border-error)] bg-[var(--bg-error-tint)] text-[var(--color-error)] transition-all hover:bg-[var(--color-error)] hover:text-white active:scale-[0.94] disabled:cursor-not-allowed disabled:opacity-50"
                  title={t('feishu.stopTurnTitle')}
                  aria-label={t('common.stop')}
                >
                  {cancelling ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Square className="h-3 w-3 fill-current" />
                  )}
                </button>
              )}

              <button
                type="button"
                disabled={(!draft.trim() && pendingImages.length === 0) || sending}
                data-feishu-send-btn="true"
                onClick={() => void handleSend()}
                title={isRunning ? t('feishu.queueSendTitle') : t('common.send')}
                aria-label={isRunning ? t('feishu.queueSendTitle') : t('common.send')}
                className="inline-flex h-[32px] w-[32px] shrink-0 items-center justify-center rounded-full bg-[var(--color-accent)] text-[var(--color-accent-fg)] transition-all hover:bg-[var(--color-accent-hover)] active:scale-[0.94] disabled:cursor-not-allowed disabled:opacity-40"
              >
                {sending ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <ArrowUp className="h-4 w-4" strokeWidth={2.25} />
                )}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
