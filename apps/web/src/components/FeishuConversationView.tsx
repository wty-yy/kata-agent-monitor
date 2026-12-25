import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
  Loader2,
  MessageSquare,
  RefreshCw,
  RotateCcw,
  SlidersHorizontal,
  Sparkles,
  Square,
  TerminalSquare,
  User,
  Wrench,
  X,
  XCircle,
} from 'lucide-react';
import type {
  ConversationToolStep,
  ConversationTranscriptResponse,
  ConversationTurnItem,
  PaneInfo,
} from '@agent-monitor/shared';
import { api } from '../utils/api';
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

  // Direct message composer
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [pendingImages, setPendingImages] = useState<
    Array<{ id: string; file: File; previewUrl: string; name: string }>
  >([]);
  const pendingImagesRef = useRef(pendingImages);
  pendingImagesRef.current = pendingImages;
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  // Auto-scroll state
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const stickBottomRef = useRef(true);
  const [showScrollBottom, setShowScrollBottom] = useState(false);

  const meta = transcript?.feishuMeta ?? pane.feishuMeta ?? null;
  const isRunning =
    pane.status === 'running' ||
    Boolean(meta?.isFeishuActiveTurn) ||
    Boolean(meta?.isWebRunningTurn);

  const transcriptInFlightRef = useRef(false);

  const loadTranscript = useCallback(
    async (silent = false) => {
      if (transcriptInFlightRef.current && silent) return;
      transcriptInFlightRef.current = true;
      if (!silent) setRefreshing(true);
      try {
        const res = await api.getFeishuTranscript(pane.key, 50);
        setTranscript((prev) => (isTranscriptContentEqual(prev, res) ? prev : res));
      } catch (err) {
        if (!silent) {
          onErrorToast(err instanceof Error ? err.message : t('feishu.loadFailed'));
        }
      } finally {
        transcriptInFlightRef.current = false;
        setLoading(false);
        setRefreshing(false);
      }
    },
    [pane.key, onErrorToast, t],
  );

  // Reset UI state when switching Feishu session
  useEffect(() => {
    setTranscript(null);
    setLoading(true);
    setEditorOpen(false);
    setTmuxOpen(false);
    setResetConfirm(false);
    stickBottomRef.current = true;
    setShowScrollBottom(false);
    setPendingImages((prev) => {
      for (const item of prev) URL.revokeObjectURL(item.previewUrl);
      return [];
    });
  }, [pane.key]);

  useEffect(() => {
    return () => {
      for (const item of pendingImagesRef.current) {
        URL.revokeObjectURL(item.previewUrl);
      }
    };
  }, []);

  const appendPendingImageFiles = useCallback(
    (rawFiles: File[]) => {
      const valid = rawFiles.filter((f) => f && f.size > 0 && isLikelyImageFile(f));
      if (valid.length === 0) {
        if (rawFiles.length > 0) {
          onErrorToast(t('term.selectValidImage'));
        }
        return;
      }
      setPendingImages((prev) => {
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
    [onErrorToast, t],
  );

  const removePendingImage = useCallback((id: string) => {
    setPendingImages((prev) => {
      const target = prev.find((item) => item.id === id);
      if (target) {
        URL.revokeObjectURL(target.previewUrl);
      }
      return prev.filter((item) => item.id !== id);
    });
  }, []);

  // Initial load & sync whenever MonitorEngine pushes fresher activity/status via WebSocket
  useEffect(() => {
    void loadTranscript(true);
  }, [pane.key, pane.lastActivityAt, pane.status, pane.conversationId, loadTranscript]);

  // Adaptive polling while running (1.2s) vs idle (20s safety poll, backed by WS updates + 304 ETag),
  // paused automatically when tab is hidden
  useEffect(() => {
    const intervalMs = isRunning ? 1200 : 20000;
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

  useEffect(() => {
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
    setAutoApproveDraft(meta.autoApproveMode || '');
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

  const handleSend = async () => {
    const text = draft.trim();
    const imagesToUpload = pendingImages;
    if ((!text && imagesToUpload.length === 0) || sending) return;
    setSending(true);
    try {
      const uploadedPaths: string[] = [];
      for (const item of imagesToUpload) {
        const payload = await prepareImageUploadPayload(item.file);
        const res = await api.uploadFeishuImage(pane.key, {
          mimeType: payload.mimeType,
          dataBase64: payload.dataBase64,
        });
        uploadedPaths.push(res.path);
      }

      let finalText = text;
      if (uploadedPaths.length > 0) {
        const imgBlock = uploadedPaths.map((p) => t('feishu.uploadedImageTag', { path: p })).join('\n');
        finalText = text
          ? `${imgBlock}\n\n${text}`
          : `${imgBlock}\n\n${t('feishu.uploadedImagePrompt')}`;
      }

      const res = await api.sendFeishuMessage(pane.key, finalText);
      setDraft('');
      setPendingImages((prev) => {
        for (const item of prev) URL.revokeObjectURL(item.previewUrl);
        return [];
      });
      stickBottomRef.current = true;
      if (res.delivery === 'tmux' && res.paneKey !== pane.key && onSelectPane) {
        onSelectPane(res.paneKey);
        return;
      }
      window.setTimeout(() => void loadTranscript(true), 250);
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
      setSending(false);
    }
  };

  const handleCancelTurn = async () => {
    setCancelling(true);
    try {
      await api.cancelFeishuTurn(pane.key);
      await loadTranscript(true);
    } catch (err) {
      onErrorToast(err instanceof Error ? err.message : t('feishu.cancelFailed'));
    } finally {
      setCancelling(false);
    }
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
                      <option value="none">{t('feishu.autoApproveNone')}</option>
                      <option value="all">{t('feishu.autoApproveAll')}</option>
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

      {/* Scrollable Antigravity Conversation Timeline */}
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        className="min-h-0 flex-1 overflow-y-auto px-3 py-4 sm:px-6"
      >
        <div className="mx-auto max-w-4xl space-y-5">
          {/* Pending Feishu High-Risk Approval Banner */}
          {meta && meta.pendingApprovals.length > 0 && (
            <div className="space-y-2 rounded-xl border border-[var(--border-attention)] bg-[var(--bg-attention-tint)]/75 p-3.5">
              <div className="flex items-center gap-2 text-[12.5px] font-semibold text-[var(--color-attention)]">
                <AlertTriangle className="h-4 w-4 shrink-0" />
                <span>{t('feishu.pendingApprovals', { count: meta.pendingApprovals.length })}</span>
              </div>
              {meta.pendingApprovals.map((ap) => (
                <div
                  key={ap.approvalId}
                  className="rounded-lg border border-[var(--border-attention)]/40 bg-[var(--bg-surface-1)]/85 px-3 py-2 text-[12px]"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium text-[var(--text-primary)]">{ap.summary}</span>
                    <span className="rounded bg-[var(--bg-surface-2)] px-1.5 py-0.5 font-mono-code text-[10.5px] text-[var(--text-muted)]">
                      {ap.approvalId}
                    </span>
                  </div>
                  <div className="mt-1 text-[11px] text-[var(--text-muted)]">
                    {t('feishu.approvalDocHint', { doc: ap.docLabel || '—', id: ap.approvalId })}
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* Active Feishu /goal & Alarm Supervision Cards */}
          {meta && meta.activeGoals.length > 0 && (
            <div className="space-y-1.5 rounded-xl border border-[var(--border-monitoring)]/60 bg-[var(--bg-monitoring-tint)]/45 p-3">
              {meta.activeGoals.map((g) => (
                <div key={g.goalId} className="flex flex-wrap items-start justify-between gap-2 text-[12px]">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 font-semibold text-[var(--color-monitoring)]">
                      <Clock className="h-3.5 w-3.5 shrink-0" />
                      <span>
                        {g.taskKind.includes('alarm') ? t('feishu.goalAlarmTitle') : t('feishu.goalWatchTitle')}
                        {t('feishu.goalRunsCount', {
                          count: `${g.iterationCount}${g.maxIterations > 0 ? `/${g.maxIterations}` : ''}`,
                        })}
                      </span>
                    </div>
                    <div className="mt-0.5 line-clamp-2 text-[11.5px] text-[var(--text-secondary)]">
                      {g.lastSummary || g.goalPrompt}
                    </div>
                  </div>
                  {g.nextRunAt && (
                    <span className="shrink-0 rounded bg-[var(--bg-surface-1)]/80 px-2 py-0.5 font-mono-code text-[10.5px] text-[var(--text-muted)] tabular-nums">
                      {t('feishu.nextRun', {
                        time: new Date(g.nextRunAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
                      })}
                    </span>
                  )}
                </div>
              ))}
            </div>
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
            className="absolute right-4 bottom-24 z-10 inline-flex h-[34px] w-[34px] items-center justify-center rounded-full border border-[var(--border-hover)] bg-[var(--bg-elevated)]/90 text-[var(--text-primary)] backdrop-blur-sm transition-colors hover:border-[var(--color-accent)] hover:bg-[var(--bg-elevated)] hover:text-[var(--color-accent)]"
            style={{ boxShadow: 'var(--shadow-floating)' }}
          >
            <ArrowDown className="h-4 w-4" strokeWidth={2.1} aria-hidden="true" />
          </motion.button>
        )}
      </AnimatePresence>

      {/* Bottom Direct Composer */}
      <div className="shrink-0 border-t border-[var(--border-panel)] bg-[var(--bg-surface-1)] px-3 py-2.5 sm:px-5">
        <div className="mx-auto max-w-4xl">
          {meta?.isFeishuActiveTurn && (
            <div className="mb-2 flex items-center gap-2 rounded-lg border border-[var(--border-running)]/50 bg-[var(--bg-running-tint)]/50 px-3 py-1.5 text-[11.5px] text-[var(--color-running)]">
              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
              <span>{t('feishu.activeTurnBanner')}</span>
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

          <div className="flex items-end gap-2 rounded-[22px] border border-[var(--border-panel)] bg-[var(--bg-inset)] p-[6px] transition-colors focus-within:border-[var(--color-accent)]">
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
                  disabled={Boolean(meta?.isFeishuActiveTurn) || sending || Boolean(meta?.isWebRunningTurn)}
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
              onChange={(e) => setDraft(e.target.value)}
              disabled={Boolean(meta?.isFeishuActiveTurn) || sending}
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
                meta?.isFeishuActiveTurn
                  ? t('feishu.placeholderActive')
                  : pendingImages.length > 0
                    ? t('feishu.placeholderWithImages')
                    : t('feishu.placeholderDefault')
              }
              className={clsx(
                'no-scrollbar block max-h-[160px] min-h-[32px] flex-1 resize-none overflow-y-hidden bg-transparent py-[6px] text-[13px] leading-[20px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none disabled:opacity-50',
                isMobile ? 'px-1.5' : 'pr-1.5 pl-3',
              )}
            />

            {meta?.isWebRunningTurn ? (
              <button
                type="button"
                disabled={cancelling}
                onClick={() => void handleCancelTurn()}
                className="inline-flex h-[32px] w-[32px] shrink-0 items-center justify-center rounded-full bg-[var(--color-error)] text-white transition-all hover:opacity-90 active:scale-[0.94] disabled:opacity-50"
                title={t('feishu.stopTurnTitle')}
                aria-label={t('common.stop')}
              >
                {cancelling ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Square className="h-3 w-3 fill-current" />
                )}
              </button>
            ) : (
              <button
                type="button"
                disabled={
                  (!draft.trim() && pendingImages.length === 0) ||
                  sending ||
                  Boolean(meta?.isFeishuActiveTurn)
                }
                onClick={() => void handleSend()}
                title={t('common.send')}
                aria-label={t('common.send')}
                className="inline-flex h-[32px] w-[32px] shrink-0 items-center justify-center rounded-full bg-[var(--color-accent)] text-[var(--color-accent-fg)] transition-all hover:bg-[var(--color-accent-hover)] active:scale-[0.94] disabled:cursor-not-allowed disabled:opacity-40"
              >
                {sending ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <ArrowUp className="h-4 w-4" strokeWidth={2.25} />
                )}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
