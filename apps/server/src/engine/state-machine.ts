import crypto from 'node:crypto';
import type {
  AgentKind,
  AttentionBucket,
  AttentionItem,
  EnrichmentSource,
  GoalProgress,
  HostInfo,
  HostStats,
  HostTree,
  LatestReplySummary,
  MonitorSnapshot,
  PaneActivityStatus,
  PaneInfo,
  TmuxSessionTree,
  TmuxWindowTree,
} from '@agent-monitor/shared';
import { isAgyAgentKind, makePaneKey } from '@agent-monitor/shared';
import type { PersistedPaneState } from '../db.js';
import type { RawTmuxPane } from '../drivers/types.js';
import { resolvePaneAgyVariant } from '../enrichment/agent-detector.js';
import {
  cleanTerminalLines,
  detectNeedsAttention,
  extractTerminalGoalProgress,
  extractTerminalLiveFooterActivity,
  extractTerminalPromptAndProgress,
  extractTerminalReply,
  isTerminalSwarmBannerDone,
  isTerminalTranscriptBrowsing,
} from '../enrichment/terminal-cleaner.js';

export interface NativeEnrichmentSignal {
  conversationTitle?: string | null;
  status?: string | null;
  stepCount?: number | null;
  isRunning?: boolean;
  isMonitoring?: boolean;
  waitingForUser?: boolean;
  promptHint?: string | null;
  latestReply?: LatestReplySummary | null;
  latestPrompt?: string | null;
  hasReplyForLatestPrompt?: boolean;
  dispatchedWorkInCurrentTurn?: boolean;
  swarmConcluded?: boolean;
  currentProgress?: string | null;
  goalProgress?: GoalProgress | null;
  lastModifiedMs?: number | null;
  lastPromptAtMs?: number | null;
  source: 'native' | 'hybrid';
}

export interface CachedCaptureAnalysis {
  rawPlain: string;
  hash: string;
  browsingTranscript: boolean | null;
  tmuxAttention: { waiting: boolean; hint: string | null } | null;
  swarmBannerDone: boolean | null;
  terminalContext: { latestPrompt: string | null; currentProgress: string | null } | null;
  liveFooterGoal: GoalProgress | null | undefined;
  terminalGoal: GoalProgress | null | undefined;
}

export interface PaneRuntimeState {
  lastHash: string | null;
  lastWidth: number;
  lastHeight: number;
  lastResizeAt: number | null;
  lastConversationId: string | null;
  lastOutputChangeAt: number | null;
  hadOutputChangeSinceIdle: boolean;
  turnStartPlain: string | null;
  lastPlain: string | null;
  lastNativeStatus: string | null;
  lastNativeStepCount: number | null;
  lastCompletedStepCount: number | null;
  lastCompletedReplyHash: string | null;
  status: PaneActivityStatus;
  statusReason: string | null;
  unread: boolean;
  /** True when a follow-up user question inside an active monitoring/Goal/Swarm pane received an unread reply. */
  monitoringReplyUnread?: boolean;
  /**
   * Preserves an unread completion flag across transient post-completion `running`/`monitoring`
   * blips (e.g. a Swarm `monitor` worker waking up briefly after `[done]`). Restored only if
   * the pane returns to idle with the exact same completed stepCount/replyHash and was not
   * explicitly marked read or aborted by Esc.
   */
  savedUnreadBeforeActive?: boolean;
  /**
   * Preserves `monitoringReplyUnread` across routine background Swarm/cron wakeups
   * (same prompt, NOT a new user question) so an unread follow-up reply badge is not lost.
   */
  savedMonitoringReplyUnread?: boolean;
  /**
   * Set to true when a new follow-up user prompt arrives inside an active monitoring/Goal/Swarm
   * pane and is awaiting a completed reply before returning to monitoring.
   */
  pendingMonitoringReply?: boolean;
  /**
   * Signature of the latest prompt that already produced a reply in this pane,
   * preventing routine Swarm/cron wakeups on the same prompt from re-emitting completion events.
   */
  lastAnsweredPromptSig?: string | null;
  /**
   * True while this pane was actively running a Swarm in the current turn, so if the Swarm
   * concludes while a separate background schedule/timer keeps `isMonitoring = true`, we still
   * surface the Swarm's final completion reply into `待看` (monitoringReplyUnread).
   */
  wasInSwarm?: boolean;
  pinned: boolean;
  customAlias: string | null;
  lastCompletedAt: number | null;
  lastReadAt: number | null;
  lastPromptAt: number | null;
  lastActivityAt: number;
  latestReply: LatestReplySummary | null;
  latestPrompt: string | null;
  hasReplyForLatestPrompt: boolean;
  currentProgress: string | null;
  goalProgress: GoalProgress | null;
  enrichmentSource: EnrichmentSource;
  conversationTitle: string | null;
  /** Memoized regex/cleaning outputs for identical `plainCapture` strings across consecutive polls. */
  cachedCaptureAnalysis?: CachedCaptureAnalysis;
}

export interface EvaluatePaneInput {
  hostId: string;
  hostName: string;
  raw: RawTmuxPane;
  isAgent: boolean;
  agentKind: AgentKind;
  agyVariant?: string | null;
  conversationId: string | null;
  plainCapture: string | null;
  native: NativeEnrichmentSignal | null;
  prev: PaneRuntimeState | null;
  persisted: PersistedPaneState | null;
  isInitialPoll: boolean;
  silenceThresholdMs: number;
  now: number;
}

export interface EvaluatePaneResult {
  pane: PaneInfo;
  runtime: PaneRuntimeState;
  emittedEvent: 'needs_attention' | 'completed' | 'running' | null;
  shouldPersist: boolean;
}

export function buildPersistedPanePatch(runtime: PaneRuntimeState): {
  unread: boolean;
  monitoringReplyUnread: boolean;
  savedUnreadBeforeActive: boolean;
  pinned: boolean;
  customAlias: string | null;
  lastCompletedAt: number | null;
  lastReadAt: number | null;
  lastPromptAt: number | null;
  latestReply: LatestReplySummary | null;
} {
  return {
    unread: runtime.unread,
    monitoringReplyUnread:
      Boolean(runtime.monitoringReplyUnread) || Boolean(runtime.savedMonitoringReplyUnread),
    savedUnreadBeforeActive: Boolean(runtime.savedUnreadBeforeActive),
    pinned: runtime.pinned,
    customAlias: runtime.customAlias,
    lastCompletedAt: runtime.lastCompletedAt,
    lastReadAt: runtime.lastReadAt,
    lastPromptAt: runtime.lastPromptAt,
    latestReply: runtime.latestReply,
  };
}

export function hashText(text: string): string {
  return crypto.createHash('sha1').update(text).digest('hex');
}

export function isPaneActivelyWorking(pane: {
  status: PaneActivityStatus;
  goalProgress?: GoalProgress | null;
}): boolean {
  return (
    pane.status === 'running' ||
    pane.status === 'monitoring' ||
    Boolean(pane.goalProgress?.active)
  );
}

export function hasUnreadMonitoringReply(pane: {
  status: PaneActivityStatus;
  unread?: boolean;
  monitoringReplyUnread?: boolean;
  goalProgress?: GoalProgress | null;
}): boolean {
  return (
    pane.status !== 'running' &&
    pane.status !== 'needs_attention' &&
    Boolean(pane.unread) &&
    Boolean(pane.monitoringReplyUnread) &&
    (pane.status === 'monitoring' || Boolean(pane.goalProgress?.active))
  );
}

function normalizePromptText(prompt: string | null | undefined): string {
  return (prompt ?? '').trim().replace(/\s+/g, ' ');
}

function makePromptSignature(
  prompt: string | null | undefined,
  promptAt?: number | null
): string | null {
  const normalized = normalizePromptText(prompt);
  const ts = normalizePositiveTimestamp(promptAt);
  if (!normalized && ts === null) return null;
  if (ts !== null) {
    return `${ts}:${normalized}`;
  }
  return normalized;
}

function isFollowUpQuestionPrompt(prompt: string | null | undefined): boolean {
  const normalized = normalizePromptText(prompt);
  if (!normalized) return false;
  if (/^\/(?:goal|swarm|schedule)(?:\b|\s|$)/i.test(normalized)) {
    return false;
  }
  return true;
}

const RESIZE_REDRAW_GRACE_MS = 5500;

function hashTerminalContent(plainCapture: string): string {
  const cleaned = cleanTerminalLines(plainCapture).join('\n');
  return hashText(cleaned || plainCapture);
}

function computeReplyHash(reply: LatestReplySummary | null): string | null {
  if (!reply) return null;
  const body = (reply.fullText || reply.preview || '').trim();
  return body ? hashText(body) : null;
}

function normalizePositiveTimestamp(ts: number | null | undefined): number | null {
  return typeof ts === 'number' && Number.isFinite(ts) && ts > 0 ? ts : null;
}

function repliesEqual(a: LatestReplySummary | null, b: LatestReplySummary | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.format === b.format &&
    a.preview === b.preview &&
    a.fullText === b.fullText &&
    a.promptHint === b.promptHint
  );
}

function resolvePromptAndProgress(opts: {
  native: NativeEnrichmentSignal | null;
  nativeTemporarilyUnavailable: boolean;
  plainCapture: string | null;
  precomputedTerminalContext?: { latestPrompt: string | null; currentProgress: string | null };
  status: PaneActivityStatus;
  statusReason: string | null;
  goalProgress: GoalProgress | null;
  latestReply: LatestReplySummary | null;
  prev: PaneRuntimeState | null;
  conversationChanged: boolean;
}): {
  latestPrompt: string | null;
  hasReplyForLatestPrompt: boolean;
  currentProgress: string | null;
} {
  const {
    native,
    nativeTemporarilyUnavailable,
    plainCapture,
    precomputedTerminalContext,
    status,
    statusReason,
    goalProgress,
    latestReply,
    prev,
    conversationChanged,
  } = opts;

  const terminalContext =
    precomputedTerminalContext !== undefined
      ? precomputedTerminalContext
      : plainCapture !== null
        ? extractTerminalPromptAndProgress(plainCapture)
        : { latestPrompt: null, currentProgress: null };

  const prevPrompt = conversationChanged ? null : (prev?.latestPrompt ?? null);
  const prevProgress = conversationChanged ? null : (prev?.currentProgress ?? null);

  let latestPrompt: string | null;
  if (native !== null) {
    latestPrompt = native.latestPrompt ?? terminalContext.latestPrompt ?? prevPrompt;
  } else if (nativeTemporarilyUnavailable) {
    latestPrompt = prevPrompt ?? terminalContext.latestPrompt ?? null;
  } else {
    latestPrompt = terminalContext.latestPrompt ?? prevPrompt;
  }

  let hasReplyForLatestPrompt: boolean;
  if (native !== null && typeof native.hasReplyForLatestPrompt === 'boolean') {
    hasReplyForLatestPrompt = native.hasReplyForLatestPrompt;
  } else if (native !== null) {
    if (status === 'running' && (!latestReply || native.latestReply === null)) {
      hasReplyForLatestPrompt = false;
    } else {
      hasReplyForLatestPrompt = Boolean(latestReply);
    }
  } else if (nativeTemporarilyUnavailable) {
    hasReplyForLatestPrompt = prev?.hasReplyForLatestPrompt ?? Boolean(latestReply);
  } else {
    hasReplyForLatestPrompt = status !== 'running' && Boolean(latestReply);
  }

  const isActivelyPending =
    native?.hasReplyForLatestPrompt === false ||
    status === 'running' ||
    status === 'monitoring' ||
    status === 'needs_attention' ||
    latestPrompt !== null;

  let currentProgress: string | null;
  if (native !== null && native.currentProgress) {
    currentProgress = native.currentProgress;
  } else if (nativeTemporarilyUnavailable && prevProgress) {
    currentProgress = prevProgress;
  } else if (!hasReplyForLatestPrompt) {
    currentProgress =
      goalProgress?.currentStep ??
      goalProgress?.phaseLabel ??
      terminalContext.currentProgress ??
      statusReason ??
      (isActivelyPending ? '正在处理中...' : null);
  } else if (status === 'running' || status === 'monitoring') {
    currentProgress =
      goalProgress?.currentStep ??
      goalProgress?.phaseLabel ??
      terminalContext.currentProgress ??
      statusReason ??
      null;
  } else {
    currentProgress = null;
  }

  return { latestPrompt, hasReplyForLatestPrompt, currentProgress };
}

function mergeNativeAndLiveFooterGoal(
  native: NativeEnrichmentSignal,
  liveFooterGoal: GoalProgress | null,
  swarmBannerDone: boolean
): { goalProgress: GoalProgress | null; isMonitoring: boolean } {
  const nativeMonitoring = Boolean(native.isMonitoring || native.goalProgress?.active);
  const footerActive = Boolean(liveFooterGoal?.active);

  if (native.isRunning) {
    return {
      goalProgress: native.goalProgress ?? liveFooterGoal ?? null,
      isMonitoring: false,
    };
  }

  // If the live TUI footer explicitly displays `Swarm(...) Done` with NO active timer/cron/agent
  // widgets below it, immediately drop pure Swarm monitoring (e.g. during remote 4s enricher cache lag)
  // while never dropping active timers/crons (`liveFooterGoal` / `scheduleInfo`) or unfinished Goal steps.
  if (
    swarmBannerDone &&
    !footerActive &&
    nativeMonitoring &&
    native.goalProgress?.mode === 'swarm' &&
    !native.goalProgress.scheduleInfo &&
    !native.goalProgress.steps.some((s) => s.status === 'in_progress' || s.status === 'pending')
  ) {
    return {
      goalProgress: null,
      isMonitoring: false,
    };
  }

  if (nativeMonitoring) {
    let goalProgress = native.goalProgress ?? liveFooterGoal ?? null;
    if (goalProgress && !goalProgress.scheduleInfo && liveFooterGoal?.scheduleInfo) {
      goalProgress = { ...goalProgress, scheduleInfo: liveFooterGoal.scheduleInfo };
    }
    return { goalProgress, isMonitoring: true };
  }

  if (footerActive && liveFooterGoal) {
    // Never let a stray Swarm footer blip override an authoritatively concluded Swarm
    if (native.swarmConcluded && liveFooterGoal.mode === 'swarm' && !liveFooterGoal.scheduleInfo) {
      return {
        goalProgress: native.goalProgress ?? null,
        isMonitoring: false,
      };
    }
    return { goalProgress: liveFooterGoal, isMonitoring: true };
  }

  return {
    goalProgress: native.goalProgress ?? null,
    isMonitoring: false,
  };
}

export function evaluatePaneTransition(input: EvaluatePaneInput): EvaluatePaneResult {
  const {
    hostId,
    hostName,
    raw,
    isAgent,
    agentKind,
    agyVariant,
    conversationId,
    plainCapture,
    native,
    prev,
    persisted,
    isInitialPoll,
    silenceThresholdMs,
    now,
  } = input;

  const paneKey = makePaneKey(hostId, raw.paneId);
  const prevCache =
    plainCapture !== null &&
    prev?.cachedCaptureAnalysis &&
    prev.cachedCaptureAnalysis.rawPlain === plainCapture
      ? prev.cachedCaptureAnalysis
      : null;

  const currentHash =
    plainCapture !== null
      ? (prevCache?.hash ?? hashTerminalContent(plainCapture))
      : prev?.lastHash ?? null;

  // Working capture analysis cache for this tick (reused across identical plainCapture strings
  // to avoid repeating expensive terminal-cleaner regex scans on every 1.5s poll).
  const captureCache: CachedCaptureAnalysis | undefined =
    plainCapture !== null
      ? prevCache
        ? { ...prevCache }
        : {
            rawPlain: plainCapture,
            hash: currentHash!,
            browsingTranscript: null,
            tmuxAttention: null,
            swarmBannerDone: null,
            terminalContext: null,
            liveFooterGoal: undefined,
            terminalGoal: undefined,
          }
      : prev?.cachedCaptureAnalysis;

  const getCachedBrowsingTranscript = (): boolean => {
    if (plainCapture === null) return false;
    if (captureCache!.browsingTranscript === null) {
      captureCache!.browsingTranscript = isTerminalTranscriptBrowsing(plainCapture);
    }
    return captureCache!.browsingTranscript;
  };

  const getCachedTmuxAttention = (): { waiting: boolean; hint: string | null } => {
    if (plainCapture === null) return { waiting: false, hint: null };
    if (captureCache!.tmuxAttention === null) {
      captureCache!.tmuxAttention = detectNeedsAttention(plainCapture);
    }
    return captureCache!.tmuxAttention;
  };

  const getCachedSwarmBannerDone = (): boolean => {
    if (plainCapture === null) return false;
    if (captureCache!.swarmBannerDone === null) {
      captureCache!.swarmBannerDone = isTerminalSwarmBannerDone(plainCapture);
    }
    return captureCache!.swarmBannerDone;
  };

  const getCachedTerminalContext = (): { latestPrompt: string | null; currentProgress: string | null } => {
    if (plainCapture === null) return { latestPrompt: null, currentProgress: null };
    if (captureCache!.terminalContext === null) {
      captureCache!.terminalContext = extractTerminalPromptAndProgress(plainCapture);
    }
    return captureCache!.terminalContext;
  };

  const getCachedLiveFooterGoal = (): GoalProgress | null => {
    if (plainCapture === null) return null;
    if (captureCache!.liveFooterGoal === undefined) {
      captureCache!.liveFooterGoal = extractTerminalLiveFooterActivity(plainCapture, now);
    }
    const cached = captureCache!.liveFooterGoal;
    return cached ? { ...cached, updatedAt: now } : null;
  };

  const getCachedTerminalGoal = (): GoalProgress | null => {
    if (plainCapture === null) return null;
    if (captureCache!.terminalGoal === undefined) {
      captureCache!.terminalGoal = extractTerminalGoalProgress(plainCapture, now);
    }
    const cached = captureCache!.terminalGoal;
    return cached ? { ...cached, updatedAt: now } : null;
  };

  // Hydrate initial state (first time seeing this pane on startup or newly discovered pane)
  if (!prev) {
    let unread = persisted?.unread ?? false;
    const pinned = persisted?.pinned ?? false;
    const customAlias = persisted?.customAlias ?? null;
    let lastCompletedAt = persisted?.lastCompletedAt ?? null;
    const lastReadAt = persisted?.lastReadAt ?? null;

    const attentionFromNative =
      native?.waitingForUser === true
        ? { waiting: true, hint: native.promptHint ?? 'Waiting for user input' }
        : { waiting: false, hint: null };
    const attentionFromTmux =
      plainCapture !== null && (isAgent || pinned)
        ? getCachedTmuxAttention()
        : { waiting: false, hint: null };
    const attention = attentionFromNative.waiting ? attentionFromNative : attentionFromTmux;
    // Trust native enricher for scrollback history, while still honoring strictly LIVE TUI footer
    // widgets below the prompt bar (active timer/cron running, N task(s), live Agent subagents)
    // so long-running schedules or Swarm workers outside transcript tails never drop to idle.
    const terminalGoal =
      native === null && plainCapture !== null && (isAgent || pinned)
        ? getCachedTerminalGoal()
        : null;
    const liveFooterGoal =
      native !== null && plainCapture !== null && (isAgent || pinned)
        ? getCachedLiveFooterGoal()
        : null;
    const initialSwarmBannerDone =
      plainCapture !== null && (isAgent || pinned)
        ? getCachedSwarmBannerDone()
        : false;
    const mergedInitialGoal =
      native !== null
        ? mergeNativeAndLiveFooterGoal(native, liveFooterGoal, initialSwarmBannerDone)
        : { goalProgress: terminalGoal, isMonitoring: Boolean(terminalGoal?.active) };
    const goalProgress: GoalProgress | null = mergedInitialGoal.goalProgress;
    const isMonitoring = Boolean(!native?.isRunning && mergedInitialGoal.isMonitoring);

    let status: PaneActivityStatus = 'idle';
    let statusReason: string | null = null;

    if (raw.dead) {
      status = 'error';
      statusReason = 'Pane exited';
    } else if (attention.waiting && (!native?.isRunning || attentionFromNative.waiting)) {
      status = 'needs_attention';
      statusReason = attention.hint;
    } else if (native?.isRunning) {
      status = 'running';
      statusReason = goalProgress?.currentStep
        ? `执行中：${goalProgress.currentStep}`
        : goalProgress?.phaseLabel ?? 'Agent running';
    } else if (isMonitoring) {
      status = 'monitoring';
      statusReason = goalProgress?.phaseLabel ?? '持续监督中';
    } else if (unread && lastCompletedAt !== null) {
      status = 'completed';
      statusReason = 'Completed';
    }

    let shouldPersist = false;
    if (
      native?.latestReply &&
      native.lastModifiedMs &&
      persisted?.latestReply?.format === 'terminal' &&
      lastCompletedAt !== null &&
      lastCompletedAt > native.lastModifiedMs + 60_000
    ) {
      // Reconcile stale bogus terminal-redraw timestamp with authoritative native timestamp
      lastCompletedAt = native.lastModifiedMs;
      unread = false;
      shouldPersist = true;
    }

    let latestReply: LatestReplySummary | null =
      native?.latestReply ?? persisted?.latestReply ?? null;
    let enrichmentSource: EnrichmentSource = native
      ? plainCapture !== null
        ? 'hybrid'
        : native.source
      : 'tmux';

    const historicalTimestamp = Math.max(
      native?.lastModifiedMs ?? 0,
      lastCompletedAt ?? 0,
      latestReply?.capturedAt ?? 0
    );

    if (!latestReply && plainCapture !== null) {
      const fallbackCapturedAt = historicalTimestamp > 0 ? historicalTimestamp : 0;
      latestReply = extractTerminalReply(plainCapture, null, fallbackCapturedAt);
      if (!native) enrichmentSource = 'tmux';
    }

    const realActivityAt = Math.max(
      native?.lastModifiedMs ?? 0,
      lastCompletedAt ?? 0,
      latestReply?.capturedAt ?? 0
    );
    const lastActivityAt =
      native?.isRunning || isMonitoring ? (realActivityAt || now) : realActivityAt;

    const initialTerminalContext = getCachedTerminalContext();
    const initialTerminalPrompt = initialTerminalContext.latestPrompt;
    const initialPromptCandidate =
      native !== null ? (native.latestPrompt ?? initialTerminalPrompt) : initialTerminalPrompt;

    const nativeHasStatus =
      native !== null && typeof native.status === 'string' && native.status.length > 0;
    const initialInProgress = status === 'running' || status === 'monitoring';
    const nativePromptAt = normalizePositiveTimestamp(native?.lastPromptAtMs);
    const persistedPromptAt = normalizePositiveTimestamp(persisted?.lastPromptAt);
    const promptAdvancedSincePersist =
      persistedPromptAt !== null &&
      nativePromptAt !== null &&
      nativePromptAt > persistedPromptAt + 1000;
    const persistedMonitoringReplyUnread = Boolean(persisted?.monitoringReplyUnread);
    const persistedSavedUnread = Boolean(persisted?.savedUnreadBeforeActive);
    const persistedReplyHash = computeReplyHash(persisted?.latestReply ?? null);
    const currentInitialReplyHash = computeReplyHash(native?.latestReply ?? null);
    const persistedUnreadMatchesCurrentReply =
      Boolean(persisted?.unread) &&
      persistedReplyHash !== null &&
      currentInitialReplyHash !== null &&
      persistedReplyHash === currentInitialReplyHash;
    const hasUnreadCompletedTimestamp =
      lastCompletedAt !== null && (lastReadAt === null || lastCompletedAt > lastReadAt);

    let monitoringReplyUnread = false;
    let savedUnreadBeforeActive = false;
    let savedMonitoringReplyUnread = false;

    if (status === 'monitoring') {
      const canPreservePersistedMonitoringReply =
        persistedMonitoringReplyUnread &&
        !promptAdvancedSincePersist &&
        hasUnreadCompletedTimestamp &&
        native?.hasReplyForLatestPrompt !== false;
      const canPreserveLegacyMonitoringReply =
        Boolean(persisted?.unread) &&
        !promptAdvancedSincePersist &&
        hasUnreadCompletedTimestamp &&
        native?.hasReplyForLatestPrompt === true &&
        Boolean(native?.latestReply) &&
        native?.dispatchedWorkInCurrentTurn !== true &&
        isFollowUpQuestionPrompt(initialPromptCandidate);
      const canPreserveSavedUnread =
        (persistedSavedUnread || persistedUnreadMatchesCurrentReply) &&
        !promptAdvancedSincePersist &&
        hasUnreadCompletedTimestamp &&
        native?.hasReplyForLatestPrompt !== false;

      if (canPreservePersistedMonitoringReply) {
        unread = true;
        monitoringReplyUnread = true;
        if (!persisted?.unread || persistedSavedUnread) shouldPersist = true;
      } else if (canPreserveLegacyMonitoringReply) {
        unread = true;
        monitoringReplyUnread = true;
        if (!persistedMonitoringReplyUnread || persistedSavedUnread) shouldPersist = true;
      } else if (canPreserveSavedUnread) {
        unread = false;
        monitoringReplyUnread = false;
        savedUnreadBeforeActive = true;
        if (persisted?.unread || persistedMonitoringReplyUnread || !persistedSavedUnread) {
          shouldPersist = true;
        }
      } else {
        unread = false;
        if (persisted?.unread || persistedMonitoringReplyUnread || persistedSavedUnread) {
          shouldPersist = true;
        }
      }
    } else if (status === 'running') {
      if (
        persistedMonitoringReplyUnread &&
        !promptAdvancedSincePersist &&
        hasUnreadCompletedTimestamp
      ) {
        unread = false;
        monitoringReplyUnread = false;
        savedMonitoringReplyUnread = true;
        if (persisted?.unread || persistedSavedUnread) shouldPersist = true;
      } else if (
        (persistedSavedUnread || persistedUnreadMatchesCurrentReply) &&
        !promptAdvancedSincePersist &&
        hasUnreadCompletedTimestamp &&
        native?.hasReplyForLatestPrompt !== false
      ) {
        unread = false;
        savedUnreadBeforeActive = true;
        if (persisted?.unread || persistedMonitoringReplyUnread || !persistedSavedUnread) {
          shouldPersist = true;
        }
      } else {
        unread = false;
        if (persisted?.unread || persistedMonitoringReplyUnread || persistedSavedUnread) {
          shouldPersist = true;
        }
      }
    } else if (
      status === 'idle' &&
      !unread &&
      !raw.dead &&
      (persistedSavedUnread || persistedMonitoringReplyUnread) &&
      !promptAdvancedSincePersist &&
      hasUnreadCompletedTimestamp &&
      native?.hasReplyForLatestPrompt !== false
    ) {
      // Restart occurred during a transient running/monitoring blip (or a monitoringReplyUnread
      // pane whose background monitor ended during the restart gap): restore completed + unread!
      status = 'completed';
      statusReason = 'Completed';
      unread = true;
      shouldPersist = true;
    } else if (
      status === 'completed' &&
      (persistedMonitoringReplyUnread || persistedSavedUnread)
    ) {
      shouldPersist = true;
    }

    // If a brand-new agent pane (e.g. a fast Feishu topic or newly opened session) appears
    // after initial startup and already completed a fresh reply within the last 90s before
    // our first poll caught it running, surface it as unread completed immediately.
    let initialEmittedEvent: 'needs_attention' | 'completed' | 'running' | null = null;
    const freshNewPaneReplyTs = Math.max(
      native?.latestReply?.capturedAt ?? 0,
      native?.lastModifiedMs ?? 0,
    );
    if (
      !isInitialPoll &&
      !persisted &&
      isAgent &&
      status === 'idle' &&
      !raw.dead &&
      native !== null &&
      native.hasReplyForLatestPrompt === true &&
      Boolean(native.latestReply) &&
      freshNewPaneReplyTs > 0 &&
      now - freshNewPaneReplyTs <= 90_000
    ) {
      status = 'completed';
      statusReason = 'Reply completed';
      unread = true;
      lastCompletedAt = Math.min(now, freshNewPaneReplyTs);
      initialEmittedEvent = 'completed';
      shouldPersist = true;
    } else if (
      persisted &&
      !persisted.unread &&
      isAgent &&
      status === 'idle' &&
      !raw.dead &&
      native !== null &&
      native.hasReplyForLatestPrompt === true &&
      Boolean(native.latestReply) &&
      freshNewPaneReplyTs > 0 &&
      now - freshNewPaneReplyTs <= 10 * 60_000
    ) {
      // Server restart / reconnect recovery: if the agent finished a genuinely NEW reply
      // during a brief server restart gap (strictly after both `lastReadAt` and `updatedAt`,
      // with a different reply body from what was persisted before restart), restore it into
      // `待看` (`unread = true`) without firing spurious restart chimes (`initialEmittedEvent = null`).
      const nativeReplyHash = computeReplyHash(native.latestReply ?? null);
      const persistedReplyHash = computeReplyHash(persisted.latestReply);
      const replyIsNew = nativeReplyHash !== null && nativeReplyHash !== persistedReplyHash;
      const completedAfterRead =
        persisted.lastReadAt === null || freshNewPaneReplyTs > persisted.lastReadAt + 1000;
      const completedAfterPersist =
        persisted.updatedAt > 0 && freshNewPaneReplyTs > persisted.updatedAt;
      const completedAfterPrevComplete =
        persisted.latestReply !== null ||
        persisted.lastCompletedAt === null ||
        freshNewPaneReplyTs > persisted.lastCompletedAt + 1000;
      if (replyIsNew && completedAfterRead && completedAfterPersist && completedAfterPrevComplete) {
        status = 'completed';
        statusReason = 'Reply completed';
        unread = true;
        lastCompletedAt = Math.min(now, freshNewPaneReplyTs);
        shouldPersist = true;
      }
    }

    const initialPromptProgress = resolvePromptAndProgress({
      native,
      nativeTemporarilyUnavailable: false,
      plainCapture,
      precomputedTerminalContext: initialTerminalContext,
      status,
      statusReason,
      goalProgress,
      latestReply,
      prev: null,
      conversationChanged: false,
    });

    let lastPromptAt: number | null = nativePromptAt ?? persistedPromptAt;
    if (lastPromptAt === null && (initialInProgress || status === 'needs_attention')) {
      lastPromptAt = realActivityAt || now;
    }

    const initialAnsweredPromptSig = initialPromptProgress.hasReplyForLatestPrompt
      ? makePromptSignature(initialPromptProgress.latestPrompt, lastPromptAt)
      : null;

    const runtime: PaneRuntimeState = {
      lastHash: currentHash,
      lastWidth: raw.width,
      lastHeight: raw.height,
      lastResizeAt: null,
      lastConversationId: conversationId,
      lastOutputChangeAt: null,
      hadOutputChangeSinceIdle: false,
      turnStartPlain: plainCapture,
      lastPlain: plainCapture,
      lastNativeStatus: nativeHasStatus ? (native.status ?? null) : null,
      lastNativeStepCount:
        nativeHasStatus && typeof native.stepCount === 'number' ? native.stepCount : null,
      lastCompletedStepCount:
        (!initialInProgress || monitoringReplyUnread) &&
        nativeHasStatus &&
        typeof native.stepCount === 'number'
          ? native.stepCount
          : null,
      lastCompletedReplyHash:
        !initialInProgress || monitoringReplyUnread
          ? computeReplyHash(latestReply)
          : savedUnreadBeforeActive || savedMonitoringReplyUnread
            ? computeReplyHash(persisted?.latestReply ?? latestReply)
            : null,
      status,
      statusReason,
      unread,
      monitoringReplyUnread,
      savedUnreadBeforeActive,
      savedMonitoringReplyUnread,
      pendingMonitoringReply: false,
      lastAnsweredPromptSig: initialAnsweredPromptSig,
      wasInSwarm: Boolean(goalProgress?.active && (goalProgress.mode === 'swarm' || goalProgress.swarmInfo)),
      pinned,
      customAlias,
      lastCompletedAt,
      lastReadAt,
      lastPromptAt,
      lastActivityAt: Math.max(lastActivityAt, lastCompletedAt ?? 0),
      latestReply,
      latestPrompt: initialPromptProgress.latestPrompt,
      hasReplyForLatestPrompt: initialPromptProgress.hasReplyForLatestPrompt,
      currentProgress: initialPromptProgress.currentProgress,
      goalProgress,
      enrichmentSource,
      conversationTitle: native?.conversationTitle ?? null,
      cachedCaptureAnalysis: captureCache,
    };

    return {
      pane: buildPaneInfo(
        paneKey,
        hostId,
        hostName,
        raw,
        isAgent,
        agentKind,
        conversationId,
        runtime,
        agyVariant
      ),
      runtime,
      // Never emit fake completion/attention notifications on initial startup; only emit for
      // brand-new post-startup panes that finished a fresh turn before our first poll.
      emittedEvent: initialEmittedEvent,
      shouldPersist,
    };
  }

  // Subsequent poll evaluation
  const conversationChanged =
    conversationId !== null &&
    prev.lastConversationId !== null &&
    conversationId !== prev.lastConversationId;
  const prevNativeStatus = conversationChanged ? null : prev.lastNativeStatus;
  const prevNativeStepCount = conversationChanged ? null : prev.lastNativeStepCount;
  const prevCompletedStepCount = conversationChanged ? null : prev.lastCompletedStepCount;
  const prevCompletedReplyHash = conversationChanged ? null : prev.lastCompletedReplyHash;

  const dimensionsChanged = raw.width !== prev.lastWidth || raw.height !== prev.lastHeight;
  const lastResizeAt = dimensionsChanged ? now : prev.lastResizeAt;
  const withinResizeGrace = lastResizeAt !== null && now - lastResizeAt <= RESIZE_REDRAW_GRACE_MS;
  const rawOutputChanged =
    plainCapture !== null && currentHash !== null && prev.lastHash !== null && currentHash !== prev.lastHash;

  // Authoritative native status: guard against transient SQLite busy / empty-status blips
  // so an idle agy/agy2/agy3 pane never falls back to tmux silence completion on a 1-tick read miss.
  const nativeHasStatus =
    native !== null && typeof native.status === 'string' && native.status.length > 0;
  const nativeTemporarilyUnavailable =
    !nativeHasStatus &&
    prevNativeStatus !== null &&
    isAgyAgentKind(agentKind) &&
    conversationId !== null;
  const hasAuthoritativeNativeStatus = nativeHasStatus || nativeTemporarilyUnavailable;
  const browsingTranscript = plainCapture !== null && getCachedBrowsingTranscript();
  const outputChanged =
    rawOutputChanged &&
    !dimensionsChanged &&
    !withinResizeGrace &&
    !browsingTranscript &&
    !hasAuthoritativeNativeStatus;

  let lastOutputChangeAt = prev.lastOutputChangeAt;
  let hadOutputChangeSinceIdle = prev.hadOutputChangeSinceIdle;
  let turnStartPlain = prev.turnStartPlain;
  let lastActivityAt = prev.lastActivityAt;

  if (outputChanged) {
    if (!hadOutputChangeSinceIdle && prev.status !== 'running') {
      turnStartPlain = prev.lastPlain;
    }
    lastOutputChangeAt = now;
    lastActivityAt = now;
    hadOutputChangeSinceIdle = true;
  }

  const nativeRunning = native?.isRunning === true;
  const terminalGoal =
    native === null && !nativeTemporarilyUnavailable && plainCapture !== null && (isAgent || prev.pinned)
      ? getCachedTerminalGoal()
      : null;
  const liveFooterGoal =
    (native !== null || nativeTemporarilyUnavailable) && plainCapture !== null && (isAgent || prev.pinned)
      ? getCachedLiveFooterGoal()
      : null;
  const swarmBannerDone =
    plainCapture !== null && (isAgent || prev.pinned)
      ? getCachedSwarmBannerDone()
      : false;
  const mergedNextGoal =
    native !== null
      ? mergeNativeAndLiveFooterGoal(native, liveFooterGoal, swarmBannerDone)
      : nativeTemporarilyUnavailable
        ? {
            goalProgress: prev.goalProgress ?? liveFooterGoal ?? null,
            isMonitoring: prev.status === 'monitoring' || Boolean(liveFooterGoal?.active),
          }
        : {
            goalProgress:
              terminalGoal ??
              (prev.goalProgress && !prev.goalProgress.active ? prev.goalProgress : null),
            isMonitoring: Boolean(terminalGoal?.active),
          };
  const goalProgress: GoalProgress | null = mergedNextGoal.goalProgress;
  const isMonitoring = Boolean(!nativeRunning && mergedNextGoal.isMonitoring);

  const nativeWasRunning = prevNativeStatus === 'CASCADE_RUN_STATUS_RUNNING';
  const nativeTransitionedToIdle = nativeHasStatus && !nativeRunning && nativeWasRunning;
  const currentNativeStepCount =
    nativeHasStatus && typeof native.stepCount === 'number' ? native.stepCount : null;
  const nativeStepAdvancedWhileIdle =
    nativeHasStatus &&
    !nativeRunning &&
    native?.hasReplyForLatestPrompt !== false &&
    prevNativeStepCount !== null &&
    currentNativeStepCount !== null &&
    currentNativeStepCount > prevNativeStepCount;
  const monitoringFinished =
    prev.status === 'monitoring' && !isMonitoring && !nativeRunning && !nativeTemporarilyUnavailable;

  const tmuxAttention =
    plainCapture !== null && (isAgent || prev.pinned)
      ? getCachedTmuxAttention()
      : { waiting: false, hint: null };

  const nativeWaiting = native?.waitingForUser === true;
  // For mid-turn CLI approval prompts, allow tmux attention once output pauses (not changing on this tick)
  const effectiveAttention = nativeWaiting
    ? { waiting: true, hint: native?.promptHint ?? 'Waiting for user input' }
    : tmuxAttention.waiting && (!outputChanged || !nativeRunning)
      ? tmuxAttention
      : { waiting: false, hint: null };

  const incomingTerminalContext = getCachedTerminalContext();
  const prevPromptText = conversationChanged ? null : prev.latestPrompt;
  const nextPrompt: string | null =
    native !== null
      ? (native.latestPrompt ?? incomingTerminalContext.latestPrompt ?? prevPromptText)
      : nativeTemporarilyUnavailable
        ? (prevPromptText ?? incomingTerminalContext.latestPrompt ?? null)
        : (incomingTerminalContext.latestPrompt ?? prevPromptText);

  const nativePromptAt = normalizePositiveTimestamp(native?.lastPromptAtMs);
  const prevPromptAt = conversationChanged ? null : prev.lastPromptAt;
  const promptTextChanged =
    normalizePromptText(nextPrompt) !== '' &&
    normalizePromptText(nextPrompt) !== normalizePromptText(prevPromptText);
  const effectiveCurrentPromptAt =
    nativePromptAt ?? (promptTextChanged ? now : prevPromptAt);
  const currentPromptSig = makePromptSignature(nextPrompt, effectiveCurrentPromptAt);

  const prevLastAnsweredPromptSig = conversationChanged ? null : (prev.lastAnsweredPromptSig ?? null);
  const incomingHasReply =
    native !== null && typeof native.hasReplyForLatestPrompt === 'boolean'
      ? native.hasReplyForLatestPrompt
      : native !== null
        ? !(nativeRunning && (!native.latestReply && !prev.latestReply)) &&
          Boolean(native.latestReply ?? prev.latestReply)
        : nativeTemporarilyUnavailable
          ? prev.hasReplyForLatestPrompt
          : !nativeRunning &&
            !outputChanged &&
            Boolean(
              prev.latestReply ||
                (plainCapture !== null ? extractTerminalReply(plainCapture, turnStartPlain, now) : null)
            );

  const wasInMonitoringContext =
    !conversationChanged &&
    (prev.status === 'monitoring' ||
      Boolean(prev.goalProgress?.active) ||
      Boolean(prev.pendingMonitoringReply));

  const hasAuthoritativeSamePromptTimestamp =
    nativePromptAt !== null &&
    prevLastAnsweredPromptSig !== null &&
    currentPromptSig !== null &&
    currentPromptSig === prevLastAnsweredPromptSig;

  const promptSigChanged =
    currentPromptSig !== null && currentPromptSig !== prevLastAnsweredPromptSig;

  const hasReplyDroppedToFalse =
    !hasAuthoritativeSamePromptTimestamp &&
    !conversationChanged &&
    prev.hasReplyForLatestPrompt === true &&
    incomingHasReply === false;

  const isNewUserPrompt = promptSigChanged || hasReplyDroppedToFalse;
  const isFollowUpPrompt = isFollowUpQuestionPrompt(nextPrompt);
  const dispatchedWork = native?.dispatchedWorkInCurrentTurn === true;
  const prevWasInSwarm =
    !conversationChanged &&
    (Boolean(prev.wasInSwarm) ||
      Boolean(prev.goalProgress?.active && (prev.goalProgress.mode === 'swarm' || prev.goalProgress.swarmInfo)));
  const currentIsActiveSwarm = Boolean(
    goalProgress?.active && (goalProgress.mode === 'swarm' || goalProgress.swarmInfo)
  );
  const swarmJustConcluded =
    prevWasInSwarm &&
    !currentIsActiveSwarm &&
    (native?.swarmConcluded === true || swarmBannerDone);

  let status: PaneActivityStatus = prev.status;
  let statusReason: string | null = prev.statusReason;
  let unread = prev.unread;
  let monitoringReplyUnread = conversationChanged ? false : Boolean(prev.monitoringReplyUnread);
  let savedUnreadBeforeActive = conversationChanged ? false : Boolean(prev.savedUnreadBeforeActive);
  let savedMonitoringReplyUnread = conversationChanged
    ? false
    : Boolean(prev.savedMonitoringReplyUnread);
  let pendingMonitoringReply = conversationChanged ? false : Boolean(prev.pendingMonitoringReply);
  let nextAnsweredPromptSig = prevLastAnsweredPromptSig;
  let shouldRecordAnsweredPromptSig = false;
  let lastCompletedAt = prev.lastCompletedAt;
  let nextCompletedStepCount = prevCompletedStepCount;
  let nextCompletedReplyHash = prevCompletedReplyHash;
  let emittedEvent: 'needs_attention' | 'completed' | 'running' | null = null;
  let justCompleted = false;

  const checkCompletionDedup = (): {
    duplicate: boolean;
    replyHash: string | null;
    candidateReply: LatestReplySummary | null;
  } => {
    const candidateReply =
      native?.latestReply ??
      (plainCapture !== null ? extractTerminalReply(plainCapture, turnStartPlain, now) : null) ??
      prev.latestReply;
    const replyHash = computeReplyHash(candidateReply);
    const hasStepBaseline = currentNativeStepCount !== null && prevCompletedStepCount !== null;
    const stepAdvanced = hasStepBaseline && currentNativeStepCount > prevCompletedStepCount;
    const replyChanged = replyHash !== prevCompletedReplyHash;

    const duplicate = hasStepBaseline
      ? !stepAdvanced && !replyChanged
      : prevCompletedReplyHash !== null && replyHash === prevCompletedReplyHash;

    return { duplicate, replyHash, candidateReply };
  };

  if (raw.dead) {
    status = 'error';
    statusReason = 'Pane exited';
    hadOutputChangeSinceIdle = false;
    monitoringReplyUnread = false;
    savedUnreadBeforeActive = false;
    savedMonitoringReplyUnread = false;
    pendingMonitoringReply = false;
  } else if (effectiveAttention.waiting) {
    status = 'needs_attention';
    statusReason = effectiveAttention.hint;
    if (wasInMonitoringContext && isNewUserPrompt) {
      savedMonitoringReplyUnread = false;
      savedUnreadBeforeActive = false;
      unread = false;
      pendingMonitoringReply = isFollowUpPrompt && !dispatchedWork;
    } else {
      if (dispatchedWork) {
        pendingMonitoringReply = false;
      }
      savedMonitoringReplyUnread =
        !conversationChanged && (Boolean(prev.monitoringReplyUnread) || savedMonitoringReplyUnread);
    }
    monitoringReplyUnread = false;
    if (prev.status !== 'needs_attention') {
      lastActivityAt = now;
      emittedEvent = 'needs_attention';
    }
  } else if (nativeRunning) {
    status = 'running';
    statusReason = goalProgress?.currentStep
      ? `执行中：${goalProgress.currentStep}`
      : goalProgress?.phaseLabel ?? 'Agent running';
    if (wasInMonitoringContext && isNewUserPrompt) {
      savedMonitoringReplyUnread = false;
      savedUnreadBeforeActive = false;
      pendingMonitoringReply = isFollowUpPrompt && !dispatchedWork;
    } else {
      if (dispatchedWork) {
        pendingMonitoringReply = false;
      }
      savedUnreadBeforeActive = !conversationChanged && (prev.unread || savedUnreadBeforeActive);
      savedMonitoringReplyUnread =
        !conversationChanged && (Boolean(prev.monitoringReplyUnread) || savedMonitoringReplyUnread);
    }
    unread = false;
    monitoringReplyUnread = false;
    hadOutputChangeSinceIdle = true;
    lastActivityAt = now;
    if (prev.status !== 'running') {
      emittedEvent = 'running';
    }
  } else if (isMonitoring) {
    // Active /goal, /schedule, Swarm, or background supervisory task — stay visibly monitoring
    // instead of dropping to idle or spamming fake "completed" alerts between timer wakeups,
    // while surfacing real standalone Q&A follow-up replies with dual green+purple unread
    // (and keeping pure purple monitoring when the turn dispatched new async work).
    status = 'monitoring';
    statusReason = goalProgress?.phaseLabel ?? '持续监督中';
    hadOutputChangeSinceIdle = false;

    const dedup = checkCompletionDedup();
    const hasMonitoringReply =
      native !== null
        ? native.hasReplyForLatestPrompt === true && Boolean(native.latestReply)
        : Boolean(dedup.candidateReply);
    const shouldEmitFollowUpReply =
      !dispatchedWork &&
      (pendingMonitoringReply ||
        swarmJustConcluded ||
        (wasInMonitoringContext && isNewUserPrompt && isFollowUpPrompt)) &&
      hasMonitoringReply &&
      !dedup.duplicate;

    if (shouldEmitFollowUpReply) {
      unread = true;
      monitoringReplyUnread = true;
      savedUnreadBeforeActive = false;
      savedMonitoringReplyUnread = false;
      pendingMonitoringReply = false;
      lastCompletedAt = now;
      lastActivityAt = now;
      justCompleted = true;
      emittedEvent = 'completed';
      nextCompletedStepCount = currentNativeStepCount ?? prevCompletedStepCount;
      nextCompletedReplyHash = dedup.replyHash ?? prevCompletedReplyHash;
      shouldRecordAnsweredPromptSig = true;
    } else if (
      !conversationChanged &&
      !isNewUserPrompt &&
      !pendingMonitoringReply &&
      (Boolean(prev.monitoringReplyUnread) || savedMonitoringReplyUnread)
    ) {
      // Preserve unread dual badge across routine Swarm/cron worker ticks until user reads it
      unread = true;
      monitoringReplyUnread = true;
      savedMonitoringReplyUnread = false;
      savedUnreadBeforeActive = false;
      if (outputChanged || nativeTransitionedToIdle || nativeStepAdvancedWhileIdle) {
        lastActivityAt = now;
      }
    } else {
      if (dispatchedWork) {
        pendingMonitoringReply = false;
        savedMonitoringReplyUnread = false;
        if (isNewUserPrompt) {
          savedUnreadBeforeActive = false;
        }
      } else if (wasInMonitoringContext && isNewUserPrompt) {
        savedMonitoringReplyUnread = false;
        savedUnreadBeforeActive = false;
        if (isFollowUpPrompt && !hasMonitoringReply) {
          pendingMonitoringReply = true;
        } else {
          pendingMonitoringReply = false;
        }
      } else if (hasMonitoringReply) {
        pendingMonitoringReply = false;
      }
      // Preserve a standalone completed unread badge across transient post-completion
      // monitoring blips (e.g. a concluded Swarm's `monitor` worker waking up) on the
      // SAME user prompt, even when the completed turn had previously dispatched work.
      const prevWasCompletedUnread =
        (prev.unread && !prev.monitoringReplyUnread) || savedUnreadBeforeActive;
      savedUnreadBeforeActive =
        !conversationChanged &&
        !isNewUserPrompt &&
        prevWasCompletedUnread;
      savedMonitoringReplyUnread = false;
      unread = false;
      monitoringReplyUnread = false;
      if (dispatchedWork || incomingHasReply || (!isFollowUpPrompt && currentPromptSig !== null)) {
        shouldRecordAnsweredPromptSig = true;
      }
      if (outputChanged || nativeTransitionedToIdle || nativeStepAdvancedWhileIdle) {
        lastActivityAt = now;
      }
    }
  } else if (nativeTransitionedToIdle || nativeStepAdvancedWhileIdle || monitoringFinished) {
    hadOutputChangeSinceIdle = false;
    const prevHadMonitoringReplyUnread =
      !conversationChanged && (Boolean(prev.monitoringReplyUnread) || savedMonitoringReplyUnread);
    monitoringReplyUnread = false;
    savedMonitoringReplyUnread = false;
    pendingMonitoringReply = false;
    const goalAllStepsDone = Boolean(
      goalProgress &&
        goalProgress.totalSteps > 0 &&
        goalProgress.doneSteps >= goalProgress.totalSteps
    );
    const abortedWithoutReply =
      (nativeTransitionedToIdle ||
        (monitoringFinished && !goalAllStepsDone && !swarmJustConcluded)) &&
      native?.hasReplyForLatestPrompt === false;
    const dedup = checkCompletionDedup();
    const prevReplyHash = computeReplyHash(prev.latestReply);
    const candidateReplyCapturedAt = normalizePositiveTimestamp(dedup.candidateReply?.capturedAt);
    const staleAlreadyReadMonitoringDrop =
      monitoringFinished &&
      !nativeTransitionedToIdle &&
      !goalAllStepsDone &&
      !swarmJustConcluded &&
      !unread &&
      !savedUnreadBeforeActive &&
      !prevHadMonitoringReplyUnread &&
      dedup.replyHash !== null &&
      prevReplyHash !== null &&
      dedup.replyHash === prevReplyHash &&
      prev.lastReadAt !== null &&
      candidateReplyCapturedAt !== null &&
      candidateReplyCapturedAt <= prev.lastReadAt;
    if (abortedWithoutReply) {
      // Turn was interrupted/cancelled (e.g. Esc) or had a mid-handoff monitoring dip before
      // producing any reply to the latest prompt: return cleanly to idle without firing a
      // false "completed" alert or stamping a bogus lastCompletedAt on a stale prior reply.
      status = 'idle';
      statusReason = null;
      unread = false;
      savedUnreadBeforeActive = false;
      nextCompletedStepCount = currentNativeStepCount ?? prevCompletedStepCount;
      nextCompletedReplyHash = dedup.replyHash ?? prevCompletedReplyHash;
    } else if (!dedup.duplicate && !staleAlreadyReadMonitoringDrop) {
      status = 'completed';
      statusReason = monitoringFinished
        ? goalProgress?.totalSteps
          ? `目标已完成 (${goalProgress.doneSteps}/${goalProgress.totalSteps})`
          : '监督任务已完成'
        : 'Reply completed';
      unread = true;
      savedUnreadBeforeActive = false;
      lastCompletedAt = now;
      lastActivityAt = now;
      justCompleted = true;
      emittedEvent = 'completed';
      nextCompletedStepCount = currentNativeStepCount ?? prevCompletedStepCount;
      nextCompletedReplyHash = dedup.replyHash ?? prevCompletedReplyHash;
      shouldRecordAnsweredPromptSig = true;
    } else {
      // Transient running/monitoring blip ended with identical stepCount & replyHash
      // (or a stale already-read monitoring drop): restore the unread completion badge
      // if it was unread prior to the blip.
      const shouldRestoreUnread =
        (unread || savedUnreadBeforeActive || prevHadMonitoringReplyUnread) &&
        lastCompletedAt !== null;
      unread = shouldRestoreUnread;
      savedUnreadBeforeActive = false;
      status = shouldRestoreUnread ? 'completed' : 'idle';
      statusReason = status === 'completed' ? prev.statusReason ?? 'Completed' : null;
    }
  } else if (outputChanged) {
    status = 'running';
    statusReason = isAgent ? 'Streaming output' : 'Active output';
    if (wasInMonitoringContext && isNewUserPrompt) {
      savedMonitoringReplyUnread = false;
      savedUnreadBeforeActive = false;
      pendingMonitoringReply = isFollowUpPrompt && !dispatchedWork;
    } else {
      if (dispatchedWork) {
        pendingMonitoringReply = false;
      }
      savedUnreadBeforeActive = !conversationChanged && (prev.unread || savedUnreadBeforeActive);
      savedMonitoringReplyUnread =
        !conversationChanged && (Boolean(prev.monitoringReplyUnread) || savedMonitoringReplyUnread);
    }
    unread = false;
    monitoringReplyUnread = false;
    if (prev.status !== 'running') {
      emittedEvent = 'running';
    }
  } else if (prev.status === 'running' || hadOutputChangeSinceIdle) {
    const silenceMs = lastOutputChangeAt !== null ? now - lastOutputChangeAt : silenceThresholdMs;
    if (silenceMs >= silenceThresholdMs) {
      hadOutputChangeSinceIdle = false;
      monitoringReplyUnread = false;
      savedMonitoringReplyUnread = false;
      pendingMonitoringReply = false;
      if (isAgent || prev.pinned) {
        const dedup = checkCompletionDedup();
        if (!dedup.duplicate) {
          status = 'completed';
          statusReason = 'Output settled';
          unread = true;
          savedUnreadBeforeActive = false;
          lastCompletedAt = now;
          lastActivityAt = now;
          justCompleted = true;
          emittedEvent = 'completed';
          nextCompletedStepCount = currentNativeStepCount ?? prevCompletedStepCount;
          nextCompletedReplyHash = dedup.replyHash ?? prevCompletedReplyHash;
          shouldRecordAnsweredPromptSig = true;
        } else {
          const shouldRestoreUnread = (unread || savedUnreadBeforeActive) && lastCompletedAt !== null;
          unread = shouldRestoreUnread;
          savedUnreadBeforeActive = false;
          status = shouldRestoreUnread ? 'completed' : 'idle';
          statusReason = status === 'completed' ? prev.statusReason ?? 'Completed' : null;
        }
      } else {
        status = 'idle';
        statusReason = null;
        savedUnreadBeforeActive = false;
      }
    } else {
      status = 'running';
      unread = false;
      monitoringReplyUnread = false;
    }
  } else if (prev.status === 'needs_attention') {
    // Attention prompt was cleared without triggering output change (e.g. prompt dismissed)
    status = unread && lastCompletedAt !== null ? 'completed' : 'idle';
    statusReason = status === 'completed' ? 'Completed' : null;
    monitoringReplyUnread = false;
    savedUnreadBeforeActive = false;
    savedMonitoringReplyUnread = false;
    pendingMonitoringReply = false;
  } else if (unread && (prev.status === 'completed' || lastCompletedAt !== null)) {
    status = 'completed';
    statusReason = prev.statusReason ?? 'Completed';
    monitoringReplyUnread = false;
    savedUnreadBeforeActive = false;
    savedMonitoringReplyUnread = false;
    pendingMonitoringReply = false;
  } else {
    status = 'idle';
    statusReason = null;
    monitoringReplyUnread = false;
    savedUnreadBeforeActive = false;
    savedMonitoringReplyUnread = false;
    pendingMonitoringReply = false;
  }

  // Compute latestReply & enrichmentSource
  let latestReply = prev.latestReply;
  let enrichmentSource: EnrichmentSource = native
    ? plainCapture !== null
      ? 'hybrid'
      : native.source
    : prev.enrichmentSource;

  if (native?.latestReply) {
    latestReply = effectiveAttention.waiting
      ? { ...native.latestReply, promptHint: effectiveAttention.hint }
      : native.latestReply;
    enrichmentSource = plainCapture !== null ? 'hybrid' : native.source;
  } else if (plainCapture !== null && (outputChanged || justCompleted || !latestReply || effectiveAttention.waiting)) {
    const extracted = extractTerminalReply(plainCapture, turnStartPlain, now);
    if (extracted) {
      latestReply = effectiveAttention.waiting
        ? { ...extracted, promptHint: effectiveAttention.hint }
        : extracted;
    }
    if (!native) enrichmentSource = 'tmux';
  }

  if (justCompleted && plainCapture !== null) {
    turnStartPlain = plainCapture;
  }

  const conversationTitle = native?.conversationTitle ?? prev.conversationTitle;
  if (native?.lastModifiedMs && native.lastModifiedMs > lastActivityAt) {
    lastActivityAt = native.lastModifiedMs;
  }

  const nextLastNativeStatus = nativeHasStatus ? (native.status ?? null) : prevNativeStatus;
  const nextLastNativeStepCount =
    currentNativeStepCount !== null
      ? Math.max(prevNativeStepCount ?? 0, currentNativeStepCount)
      : prevNativeStepCount;

  const promptProgress = resolvePromptAndProgress({
    native,
    nativeTemporarilyUnavailable,
    plainCapture,
    precomputedTerminalContext: incomingTerminalContext,
    status,
    statusReason,
    goalProgress,
    latestReply,
    prev,
    conversationChanged,
  });

  let lastPromptAt: number | null = nativePromptAt ?? prevPromptAt;
  if (nativePromptAt === null && !nativeTemporarilyUnavailable) {
    const promptChangedToNew =
      promptProgress.latestPrompt !== null &&
      promptProgress.latestPrompt !== (conversationChanged ? null : prev.latestPrompt);
    const enteredRunningTurn =
      status === 'running' && prev.status !== 'running' && prev.status !== 'monitoring';
    if (promptChangedToNew || enteredRunningTurn) {
      lastPromptAt = now;
    } else if (
      lastPromptAt === null &&
      (status === 'running' || status === 'monitoring' || status === 'needs_attention')
    ) {
      lastPromptAt = now;
    }
  }

  if (shouldRecordAnsweredPromptSig) {
    const sig = makePromptSignature(promptProgress.latestPrompt, lastPromptAt);
    if (sig !== null) {
      nextAnsweredPromptSig = sig;
    }
  }

  const nextWasInSwarm = currentIsActiveSwarm
    ? true
    : status === 'running' || status === 'needs_attention'
      ? prevWasInSwarm && !isNewUserPrompt && native?.swarmConcluded !== true && !swarmBannerDone
      : false;

  const runtime: PaneRuntimeState = {
    lastHash: currentHash,
    lastWidth: raw.width,
    lastHeight: raw.height,
    lastResizeAt,
    lastConversationId: conversationId ?? prev.lastConversationId,
    lastOutputChangeAt,
    hadOutputChangeSinceIdle,
    turnStartPlain,
    lastPlain: plainCapture ?? prev.lastPlain,
    lastNativeStatus: nextLastNativeStatus,
    lastNativeStepCount: nextLastNativeStepCount,
    lastCompletedStepCount: nextCompletedStepCount,
    lastCompletedReplyHash: nextCompletedReplyHash,
    status,
    statusReason,
    unread,
    monitoringReplyUnread,
    savedUnreadBeforeActive,
    savedMonitoringReplyUnread,
    pendingMonitoringReply,
    lastAnsweredPromptSig: nextAnsweredPromptSig,
    wasInSwarm: nextWasInSwarm,
    pinned: prev.pinned,
    customAlias: prev.customAlias,
    lastCompletedAt,
    lastReadAt: prev.lastReadAt,
    lastPromptAt,
    lastActivityAt,
    latestReply,
    latestPrompt: promptProgress.latestPrompt,
    hasReplyForLatestPrompt: promptProgress.hasReplyForLatestPrompt,
    currentProgress: promptProgress.currentProgress,
    goalProgress,
    enrichmentSource,
    conversationTitle,
    cachedCaptureAnalysis: captureCache,
  };

  const prevPersistedMonitoringReply =
    Boolean(prev.monitoringReplyUnread) || Boolean(prev.savedMonitoringReplyUnread);
  const nextPersistedMonitoringReply =
    Boolean(runtime.monitoringReplyUnread) || Boolean(runtime.savedMonitoringReplyUnread);
  const shouldPersist =
    runtime.unread !== prev.unread ||
    nextPersistedMonitoringReply !== prevPersistedMonitoringReply ||
    Boolean(runtime.savedUnreadBeforeActive) !== Boolean(prev.savedUnreadBeforeActive) ||
    runtime.pinned !== prev.pinned ||
    runtime.customAlias !== prev.customAlias ||
    runtime.lastCompletedAt !== prev.lastCompletedAt ||
    runtime.lastReadAt !== prev.lastReadAt ||
    runtime.lastPromptAt !== prev.lastPromptAt ||
    !repliesEqual(runtime.latestReply, prev.latestReply);

  return {
    pane: buildPaneInfo(
      paneKey,
      hostId,
      hostName,
      raw,
      isAgent,
      agentKind,
      conversationId,
      runtime,
      agyVariant
    ),
    runtime,
    emittedEvent,
    shouldPersist,
  };
}

export function buildPaneInfo(
  paneKey: string,
  hostId: string,
  hostName: string,
  raw: RawTmuxPane,
  isAgent: boolean,
  agentKind: AgentKind,
  conversationId: string | null,
  runtime: PaneRuntimeState,
  agyVariant?: string | null
): PaneInfo {
  const resolvedAgyVariant = resolvePaneAgyVariant(agentKind, agyVariant);
  return {
    key: paneKey,
    hostId,
    hostName,
    sessionId: raw.sessionId,
    sessionName: raw.sessionName,
    windowId: raw.windowId,
    windowIndex: raw.windowIndex,
    windowName: raw.windowName,
    paneId: raw.paneId,
    paneIndex: raw.paneIndex,
    target: `${raw.sessionName}:${raw.windowIndex}.${raw.paneIndex}`,
    width: raw.width,
    height: raw.height,
    windowPaneCount: raw.windowPaneCount ?? 1,
    windowZoomed: raw.windowZoomed ?? false,
    active: raw.active,
    dead: raw.dead,
    currentCommand: raw.currentCommand,
    paneTitle: raw.paneTitle,
    currentPath: raw.currentPath,
    pid: raw.pid,
    isAgent,
    agentKind,
    ...(resolvedAgyVariant ? { agyVariant: resolvedAgyVariant } : {}),
    conversationId,
    conversationTitle: runtime.conversationTitle,
    customAlias: runtime.customAlias,
    status: runtime.status,
    statusReason: runtime.statusReason,
    unread: runtime.unread,
    ...(runtime.monitoringReplyUnread ? { monitoringReplyUnread: true } : {}),
    pinned: runtime.pinned,
    lastCompletedAt: runtime.lastCompletedAt,
    lastActivityAt: runtime.lastActivityAt,
    lastReadAt: runtime.lastReadAt,
    lastPromptAt: runtime.lastPromptAt,
    latestReply: runtime.latestReply,
    latestPrompt: runtime.latestPrompt,
    hasReplyForLatestPrompt: runtime.hasReplyForLatestPrompt,
    currentProgress: runtime.currentProgress,
    goalProgress: runtime.goalProgress,
    enrichmentSource: runtime.enrichmentSource,
    ...(raw.tmuxSocket ? { tmuxSocket: raw.tmuxSocket } : {}),
  };
}

export function computeHostStats(panes: PaneInfo[]): HostStats {
  let totalPanes = 0;
  let agentPanes = 0;
  let needsAttention = 0;
  let unreadCompleted = 0;
  let running = 0;
  let monitoring = 0;
  let archivedPanes = 0;

  for (const pane of panes) {
    if (pane.archived) {
      archivedPanes++;
      continue;
    }
    totalPanes++;
    if (pane.isAgent) agentPanes++;
    if (pane.status === 'needs_attention') {
      needsAttention++;
    } else if (pane.isAgent && pane.status === 'running') {
      running++;
    } else if (pane.status === 'monitoring' || Boolean(pane.goalProgress?.active)) {
      monitoring++;
      if (hasUnreadMonitoringReply(pane)) {
        unreadCompleted++;
      }
    } else if (
      !isPaneActivelyWorking(pane) &&
      pane.unread &&
      (pane.status === 'completed' || pane.lastCompletedAt !== null)
    ) {
      unreadCompleted++;
    }
  }

  return {
    totalPanes,
    agentPanes,
    needsAttention,
    unreadCompleted,
    running,
    monitoring,
    ...(archivedPanes > 0 ? { archivedPanes } : {}),
  };
}

export function buildSessionTrees(
  panes: PaneInfo[],
  rawSessionAttached: Map<string, boolean>,
  rawWindowActive: Map<string, boolean>
): TmuxSessionTree[] {
  const sessionMap = new Map<
    string,
    {
      sessionId: string;
      sessionName: string;
      attached: boolean;
      tmuxSocket?: string;
      windows: Map<
        string,
        {
          windowId: string;
          windowIndex: number;
          windowName: string;
          active: boolean;
          panes: PaneInfo[];
        }
      >;
    }
  >();

  for (const pane of panes) {
    let sess = sessionMap.get(pane.sessionId);
    if (!sess) {
      sess = {
        sessionId: pane.sessionId,
        sessionName: pane.sessionName,
        attached: rawSessionAttached.get(pane.sessionId) ?? false,
        ...(pane.tmuxSocket ? { tmuxSocket: pane.tmuxSocket } : {}),
        windows: new Map(),
      };
      sessionMap.set(pane.sessionId, sess);
    }

    let win = sess.windows.get(pane.windowId);
    if (!win) {
      win = {
        windowId: pane.windowId,
        windowIndex: pane.windowIndex,
        windowName: pane.windowName,
        active: rawWindowActive.get(pane.windowId) ?? false,
        panes: [],
      };
      sess.windows.set(pane.windowId, win);
    }

    win.panes.push(pane);
  }

  const sessions: TmuxSessionTree[] = [];

  for (const sess of sessionMap.values()) {
    const windows: TmuxWindowTree[] = [];
    let sessUnread = 0;
    let sessAttention = 0;
    let sessRunning = 0;
    let sessMonitoring = 0;
    let sessAgents = 0;
    let sessTotal = 0;
    let sessArchived = 0;

    for (const win of sess.windows.values()) {
      win.panes.sort((a, b) => a.paneIndex - b.paneIndex);
      let unreadCount = 0;
      let attentionCount = 0;
      let runningCount = 0;
      let monitoringCount = 0;
      let agentPaneCount = 0;
      let activePaneCount = 0;
      let archivedCount = 0;

      for (const pane of win.panes) {
        if (pane.archived) {
          archivedCount++;
          continue;
        }
        activePaneCount++;
        if (
          hasUnreadMonitoringReply(pane) ||
          (!isPaneActivelyWorking(pane) && pane.status !== 'needs_attention' && pane.unread)
        ) {
          unreadCount++;
        }
        if (pane.status === 'needs_attention') attentionCount++;
        if (pane.isAgent && pane.status === 'running') runningCount++;
        if (
          pane.status === 'monitoring' ||
          (pane.status !== 'needs_attention' &&
            !(pane.isAgent && pane.status === 'running') &&
            Boolean(pane.goalProgress?.active))
        ) {
          monitoringCount++;
        }
        if (pane.isAgent) agentPaneCount++;
      }

      sessUnread += unreadCount;
      sessAttention += attentionCount;
      sessRunning += runningCount;
      sessMonitoring += monitoringCount;
      sessAgents += agentPaneCount;
      sessTotal += activePaneCount;
      sessArchived += archivedCount;

      windows.push({
        windowId: win.windowId,
        windowIndex: win.windowIndex,
        windowName: win.windowName,
        active: win.active,
        panes: win.panes,
        unreadCount,
        attentionCount,
        runningCount,
        monitoringCount,
        agentPaneCount,
        ...(archivedCount > 0 ? { archivedCount } : {}),
      });
    }

    windows.sort((a, b) => a.windowIndex - b.windowIndex);

    sessions.push({
      sessionId: sess.sessionId,
      sessionName: sess.sessionName,
      attached: sess.attached,
      ...(sess.tmuxSocket ? { tmuxSocket: sess.tmuxSocket } : {}),
      windows,
      unreadCount: sessUnread,
      attentionCount: sessAttention,
      runningCount: sessRunning,
      monitoringCount: sessMonitoring,
      agentPaneCount: sessAgents,
      totalPaneCount: sessTotal,
      ...(sessArchived > 0 ? { archivedCount: sessArchived } : {}),
    });
  }

  sessions.sort((a, b) =>
    a.sessionName.localeCompare(b.sessionName, undefined, { numeric: true, sensitivity: 'base' })
  );
  return sessions;
}

const BUCKET_RANK: Record<AttentionBucket, number> = {
  needs_attention: 0,
  unread_completed: 1,
  pinned: 2,
  running: 3,
  monitoring: 3,
};

const BUCKET_BASE_SCORE: Record<AttentionBucket, number> = {
  needs_attention: 5_000_000_000_000,
  unread_completed: 4_000_000_000_000,
  pinned: 3_000_000_000_000,
  running: 2_000_000_000_000,
  monitoring: 2_000_000_000_000,
};

/**
 * Stable sort timestamp for Priority Attention Queue ordering:
 * prefers the user's most recent prompt timestamp (`lastPromptAt`) so cards never
 * jump up and down on poll/spinner/tool ticks or staggered multi-host updates.
 */
export function getAttentionSortTimestamp(pane: PaneInfo, bucket: AttentionBucket): number {
  const promptAt = normalizePositiveTimestamp(pane.lastPromptAt);
  if (promptAt !== null) {
    return promptAt;
  }
  if (bucket === 'unread_completed') {
    return pane.lastCompletedAt ?? pane.lastActivityAt;
  }
  return pane.lastActivityAt;
}

/**
 * Returns true when a pane's active supervisory state is a routine scheduled
 * patrol (cron/timer alarm) rather than an active /goal or Swarm session.
 * Routine scheduled patrols stay visible in the session tree and overview,
 * but do not clutter the Priority Attention Queue while sleeping between runs.
 */
export function isRoutineScheduledMonitor(pane: Pick<PaneInfo, 'goalProgress'>): boolean {
  const gp = pane.goalProgress;
  if (!gp) return false;
  if (gp.totalSteps > 0 || gp.steps.length > 0 || gp.mode === 'goal' || gp.mode === 'swarm') {
    return false;
  }
  if (gp.mode === 'schedule') return true;
  return Boolean(gp.scheduleInfo);
}

/**
 * Builds the strictly prioritized attention queue:
 * 1. needs_attention (most recent user prompt first)
 * 2. unread_completed (!isPaneActivelyWorking && unread && (completed || lastCompletedAt != null), most recent prompt first, fallback lastCompletedAt)
 * 3. pinned (pinned panes not already in buckets 1-2, most recent prompt first)
 * 4. running + monitoring (unified active tier; excludes routine cron/timer patrols; sorted strictly by most recent prompt DESC so active panes never jump)
 */
export function buildAttentionQueue(allPanes: PaneInfo[]): AttentionItem[] {
  const items: AttentionItem[] = [];

  for (const pane of allPanes) {
    if (pane.archived) continue;
    let bucket: AttentionBucket | null = null;

    if (pane.status === 'needs_attention') {
      bucket = 'needs_attention';
    } else if (
      hasUnreadMonitoringReply(pane) ||
      (!isPaneActivelyWorking(pane) &&
        pane.unread &&
        (pane.status === 'completed' || pane.lastCompletedAt !== null))
    ) {
      bucket = 'unread_completed';
    } else if (pane.pinned) {
      bucket = 'pinned';
    } else if (pane.isAgent && pane.status === 'running') {
      bucket = 'running';
    } else if (
      (pane.status === 'monitoring' || pane.goalProgress?.active) &&
      !isRoutineScheduledMonitor(pane)
    ) {
      bucket = 'monitoring';
    }

    if (!bucket) continue;

    const timeScore = getAttentionSortTimestamp(pane, bucket);
    // Normalize timestamp within 0..999_999_999_999ms range (fits easily within safe integers)
    const normalizedTs = Math.max(0, Math.min(999_999_999_999, Math.floor(timeScore / 10)));
    items.push({
      paneKey: pane.key,
      bucket,
      priorityScore: BUCKET_BASE_SCORE[bucket] + normalizedTs,
      pane,
    });
  }

  items.sort((a, b) => {
    const rankDiff = BUCKET_RANK[a.bucket] - BUCKET_RANK[b.bucket];
    if (rankDiff !== 0) return rankDiff;

    const aTime = getAttentionSortTimestamp(a.pane, a.bucket);
    const bTime = getAttentionSortTimestamp(b.pane, b.bucket);
    if (bTime !== aTime) return bTime - aTime;

    return a.paneKey.localeCompare(b.paneKey);
  });

  return items;
}

export function assembleSnapshot(hostTrees: HostTree[], now: number = Date.now()): MonitorSnapshot {
  // Guarantee local host is always index 0, followed by remotes by order ASC
  const sortedTrees = [...hostTrees].sort((a, b) => {
    if (a.host.isLocal && !b.host.isLocal) return -1;
    if (!a.host.isLocal && b.host.isLocal) return 1;
    if (a.host.order !== b.host.order) return a.host.order - b.host.order;
    return a.host.name.localeCompare(b.host.name);
  });

  const hosts = sortedTrees.map((t) => t.host);
  const allPanes: PaneInfo[] = [];
  for (const tree of sortedTrees) {
    for (const sess of tree.sessions) {
      for (const win of sess.windows) {
        for (const pane of win.panes) {
          allPanes.push(pane);
        }
      }
    }
  }

  return {
    hosts,
    trees: sortedTrees,
    attentionQueue: buildAttentionQueue(allPanes),
    updatedAt: now,
  };
}
