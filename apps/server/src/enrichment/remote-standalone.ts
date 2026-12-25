import path from 'node:path';
import type {
  AgentKind,
  ConversationTurnItem,
  GoalProgress,
  GoalStepItem,
  GoalStepStatus,
  GoalWorkMode,
  LatestReplySummary,
  PaneInfo,
  StandalonePaneMeta,
  StandaloneTranscriptResponse,
  StandaloneTranscriptSource,
} from '@agent-monitor/shared';
import {
  isAgyAgentKind,
  makeStandalonePaneId,
  parseStandalonePaneId,
} from '@agent-monitor/shared';
import {
  agyVariantToAgentKind,
  detectAgyVariantFromEnv,
  extractConversationId,
  normalizeAgyVariantName,
} from './agent-detector.js';
import { estimateCronMaxIntervalMs, parseAgyTimestamp } from './agy-enricher.js';
import { parseAgyTranscriptTurns } from './feishu-agent.js';
import {
  classifyHostTerminal,
  decodePtsFromTtyNr,
  detectStandaloneAgentFromArgs,
  parseClaudeTranscriptTurns,
  parseCodexTranscriptTurns,
  type HostTerminalInfo,
  type StandaloneAgentSession,
} from './standalone-agent.js';
import {
  buildCompactPreview,
  cleanSingleLineText,
  formatToolCallProgress,
} from './terminal-cleaner.js';

export interface RemoteStandaloneAncestor {
  pid: number;
  comm: string;
  args: string[];
}

export interface RemoteStandaloneRawCandidate {
  pid: number;
  ppid: number;
  comm: string;
  tty: string | null;
  ttyNr: number;
  cwd: string;
  args: string[];
  ancestors: RemoteStandaloneAncestor[];
  env: Record<string, string>;
  startedAt: number | null;
  presenceConvId: string | null;
  transcriptPath?: string | null;
  transcriptSource?: StandaloneTranscriptSource;
  agy?: {
    conversationId?: string | null;
    title?: string | null;
    status?: string;
    notFullyIdle?: boolean;
    stepCount?: number;
    lastModified?: string | null;
    lastUserInput?: string | null;
    steps?: Array<{ title?: string; status?: string }>;
    isGoal?: boolean;
    goalTitle?: string | null;
    schedule?: { dur?: unknown; cron?: unknown; prompt?: string; createdAt?: string } | null;
    hasRunningBg?: boolean;
    dispatchedWorkInCurrentTurn?: boolean;
    hasCleanFinalReply?: boolean;
    swarmConcluded?: boolean;
    waitingForUser?: boolean;
    promptHint?: string | null;
    latestReply?: { text?: string; createdAt?: string } | null;
    latestPrompt?: string | null;
    latestPromptAt?: string | null;
    hasReplyForLatestPrompt?: boolean;
    latestTool?: { name?: string; args?: Record<string, unknown> } | null;
    latestThought?: string | null;
    swarm?: { title?: string; activeWorkers?: number; totalWorkers?: number; postCount?: number } | null;
    transcriptPath?: string | null;
  } | null;
  claude?: {
    sessionId?: string | null;
    title?: string | null;
    model?: string | null;
    isRunning?: boolean;
    latestPrompt?: string | null;
    latestPromptAtMs?: number | null;
    latestReply?: { text?: string; tsMs?: number } | null;
    hasReplyForLatestPrompt?: boolean;
    latestTool?: { name?: string; args?: Record<string, unknown> } | null;
    lastModifiedMs?: number | null;
    turnCount?: number;
    transcriptPath?: string | null;
  } | null;
  codex?: {
    sessionId?: string | null;
    title?: string | null;
    model?: string | null;
    isRunning?: boolean;
    latestPrompt?: string | null;
    latestPromptAtMs?: number | null;
    latestReply?: { text?: string; tsMs?: number } | null;
    hasReplyForLatestPrompt?: boolean;
    latestTool?: { name?: string; args?: Record<string, unknown> } | null;
    lastModifiedMs?: number | null;
    turnCount?: number;
    transcriptPath?: string | null;
  } | null;
}

export interface RemoteStandaloneScanPayload {
  candidates?: RemoteStandaloneRawCandidate[];
}

export interface CachedRemoteStandaloneSession {
  session: StandaloneAgentSession;
  transcriptPath: string | null;
}

export interface RemoteStandaloneTranscriptPayload {
  found?: boolean;
  source?: StandaloneTranscriptSource;
  path?: string | null;
  mtimeMs?: number | null;
  truncatedHead?: boolean;
  isRunning?: boolean;
  title?: string | null;
  conversationId?: string | null;
  text?: string;
}

const SHELL_NAMES = new Set(['zsh', 'bash', 'fish', 'sh', 'dash', 'ksh']);

function normalizeExeBasename(arg: string): string {
  const trimmed = arg.trim();
  if (!trimmed) return '';
  return path.basename(trimmed).replace(/^-+/, '').toLowerCase();
}

function isTmuxAncestorEntry(anc: RemoteStandaloneAncestor): boolean {
  const comm = (anc.comm || '').trim().toLowerCase();
  const exe = anc.args.length > 0 ? normalizeExeBasename(anc.args[0]) : '';
  return comm === 'tmux' || comm.startsWith('tmux:') || comm.startsWith('tmux ') || exe === 'tmux';
}

/**
 * Classifies the hosting terminal/shell environment for a standalone non-tmux process
 * running on a remote SSH host (VS Code Remote SSH, GNU Screen, Jupyter, GUI terminal,
 * or interactive SSH bash/zsh/fish shell).
 */
export function classifyRemoteHostTerminal(
  ancestors: RemoteStandaloneAncestor[],
  env: Record<string, string>
): HostTerminalInfo {
  let detectedShell: string | null = null;
  let sawSshd = false;
  let sawScreen = false;
  let sawJupyter = false;

  for (const anc of ancestors) {
    const commLower = (anc.comm || '').trim().toLowerCase();
    const exeBase = anc.args.length > 0 ? normalizeExeBasename(anc.args[0]) : '';
    const joinedLower = anc.args.join(' ').toLowerCase();

    if (
      joinedLower.includes('.vscode-server') ||
      joinedLower.includes('.cursor-server') ||
      joinedLower.includes('.windsurf-server') ||
      exeBase === 'code-server' ||
      commLower === 'code-server' ||
      (joinedLower.includes('ptyhost') &&
        (joinedLower.includes('vscode') ||
          joinedLower.includes('cursor') ||
          joinedLower.includes('windsurf') ||
          joinedLower.includes('code')))
    ) {
      return { terminalApp: 'vscode-remote', terminalLabel: 'VS Code SSH' };
    }

    if (exeBase === 'screen' || commLower === 'screen') {
      sawScreen = true;
    }

    if (
      exeBase.startsWith('jupyter') ||
      commLower.startsWith('jupyter') ||
      joinedLower.includes('ipykernel')
    ) {
      sawJupyter = true;
    }

    if (exeBase === 'sshd' || commLower === 'sshd' || commLower.startsWith('sshd:')) {
      sawSshd = true;
    }

    if (!detectedShell) {
      if (SHELL_NAMES.has(exeBase)) {
        detectedShell = exeBase;
      } else if (SHELL_NAMES.has(commLower)) {
        detectedShell = commLower;
      }
    }
  }

  if (env.VSCODE_IPC_HOOK_CLI || env.VSCODE_GIT_ASKPASS_NODE) {
    return { terminalApp: 'vscode-remote', terminalLabel: 'VS Code SSH' };
  }

  if (sawScreen || (env.STY && env.STY.trim().length > 0)) {
    return { terminalApp: 'screen', terminalLabel: 'GNU Screen' };
  }

  if (sawJupyter) {
    return { terminalApp: 'jupyter', terminalLabel: 'Jupyter' };
  }

  // Check if a desktop terminal emulator is running directly on the remote machine (e.g. X11/VNC)
  const localClassified = classifyHostTerminal(ancestors, env);
  if (localClassified.terminalApp !== 'terminal') {
    if (localClassified.terminalApp === 'vscode') {
      return { terminalApp: 'vscode-remote', terminalLabel: 'VS Code SSH' };
    }
    return localClassified;
  }

  if (sawSshd || env.SSH_TTY || env.SSH_CONNECTION) {
    return {
      terminalApp: 'ssh-shell',
      terminalLabel: detectedShell ? `SSH (${detectedShell})` : 'SSH Shell',
    };
  }

  if (detectedShell) {
    return {
      terminalApp: `shell-${detectedShell}`,
      terminalLabel: `SSH (${detectedShell})`,
    };
  }

  return { terminalApp: 'remote-shell', terminalLabel: 'Remote Shell' };
}

function formatFallbackTitle(title: string | null | undefined, latestPrompt: string | null): string | null {
  if (title && title.trim()) return title.trim().slice(0, 72);
  if (latestPrompt && latestPrompt.trim()) {
    const clean = latestPrompt.replace(/\s+/g, ' ').trim();
    return clean.length > 52 ? `${clean.slice(0, 51)}…` : clean;
  }
  return null;
}

/**
 * Parses the JSON output produced by `REMOTE_STANDALONE_SCAN_SCRIPT` into
 * `StandaloneAgentSession` records matching the exact schema used by local
 * `StandaloneAgentMonitor` and `MonitorEngine`.
 */
export function parseRemoteStandaloneScanOutput(
  payload: RemoteStandaloneScanPayload,
  opts?: {
    tmuxPids?: ReadonlySet<number>;
    claimedConversationIds?: ReadonlySet<string>;
    now?: number;
  }
): {
  sessions: StandaloneAgentSession[];
  cachedByPid: Map<number, CachedRemoteStandaloneSession>;
} {
  const now = opts?.now ?? Date.now();
  const tmuxPids = opts?.tmuxPids;
  const claimedConversationIds = new Set<string>();
  if (opts?.claimedConversationIds) {
    for (const cid of opts.claimedConversationIds) {
      if (cid) claimedConversationIds.add(cid.toLowerCase());
    }
  }

  interface EnrichedCandidate {
    raw: RemoteStandaloneRawCandidate;
    agentKind: AgentKind;
    agyVariant: string | null;
    currentCommand: string;
    tty: string | null;
    terminal: HostTerminalInfo;
    ancestorPids: Set<number>;
    directConvId: string | null;
    cmdline: string;
  }

  const rawCandidates = Array.isArray(payload?.candidates) ? payload.candidates : [];
  const filtered: EnrichedCandidate[] = [];

  for (const cand of rawCandidates) {
    if (!cand || !Number.isInteger(cand.pid) || cand.pid <= 0) continue;
    const args = Array.isArray(cand.args) ? cand.args.filter((a) => typeof a === 'string' && a.length > 0) : [];
    if (args.length === 0) continue;

    // Exclude anything inside tmux (by PID, ancestor PID, ancestor comm, or TMUX env)
    if (tmuxPids && tmuxPids.has(cand.pid)) continue;
    const env = cand.env && typeof cand.env === 'object' ? cand.env : {};
    if (typeof env.TMUX === 'string' && env.TMUX.trim().length > 0) continue;

    const ancestors = Array.isArray(cand.ancestors) ? cand.ancestors : [];
    const ancestorPids = new Set<number>();
    let insideTmux = false;
    for (const anc of ancestors) {
      if (anc && Number.isInteger(anc.pid) && anc.pid > 0) {
        ancestorPids.add(anc.pid);
        if (tmuxPids && tmuxPids.has(anc.pid)) {
          insideTmux = true;
          break;
        }
      }
      if (anc && isTmuxAncestorEntry(anc)) {
        insideTmux = true;
        break;
      }
    }
    if (insideTmux) continue;

    const detected = detectStandaloneAgentFromArgs(args);
    if (!detected) continue;

    let agentKind = detected.agentKind;
    let currentCommand = detected.currentCommand;
    let agyVariant: string | null = isAgyAgentKind(agentKind)
      ? normalizeAgyVariantName(detected.currentCommand) ?? agentKind
      : null;
    if (isAgyAgentKind(agentKind)) {
      const envVariant = detectAgyVariantFromEnv(env);
      if (envVariant) {
        agyVariant = envVariant;
        agentKind = agyVariantToAgentKind(envVariant);
        currentCommand = envVariant;
      }
    }

    const tty =
      (typeof cand.tty === 'string' && cand.tty.trim() ? cand.tty.trim() : null) ??
      (Number.isFinite(cand.ttyNr) ? decodePtsFromTtyNr(cand.ttyNr) : null);

    const terminal = classifyRemoteHostTerminal(ancestors, env);
    const cmdline = args.join(' ');
    const directConvId =
      (cand.presenceConvId && cand.presenceConvId.trim().toLowerCase()) ||
      extractConversationId(cmdline) ||
      null;

    filtered.push({
      raw: cand,
      agentKind,
      agyVariant,
      currentCommand,
      tty,
      terminal,
      ancestorPids,
      directConvId,
      cmdline,
    });
  }

  // Deduplicate wrapper -> child agent process pairs sharing same agentKind & TTY
  // (keep the leafmost actual agent process, matching local StandaloneAgentMonitor).
  const suppressedWrapperPids = new Set<number>();
  for (const child of filtered) {
    for (const maybeParent of filtered) {
      if (maybeParent.raw.pid === child.raw.pid) continue;
      if (
        child.ancestorPids.has(maybeParent.raw.pid) &&
        maybeParent.agentKind === child.agentKind &&
        maybeParent.tty === child.tty
      ) {
        suppressedWrapperPids.add(maybeParent.raw.pid);
      }
    }
  }

  const kept = filtered.filter((c) => !suppressedWrapperPids.has(c.raw.pid));
  kept.sort((a, b) => {
    const appDiff = a.terminal.terminalApp.localeCompare(b.terminal.terminalApp);
    if (appDiff !== 0) return appDiff;
    const startDiff = (a.raw.startedAt ?? 0) - (b.raw.startedAt ?? 0);
    if (startDiff !== 0) return startDiff;
    return a.raw.pid - b.raw.pid;
  });

  const sessions: StandaloneAgentSession[] = [];
  const cachedByPid = new Map<number, CachedRemoteStandaloneSession>();

  for (const item of kept) {
    const { raw, agentKind, agyVariant, currentCommand, tty, terminal, directConvId, cmdline } = item;

    let conversationId: string | null = directConvId;
    let sessionTitle: string | null = null;
    let model: string | null = null;
    let isRunning = false;
    let isMonitoring = false;
    let waitingForUser = false;
    let promptHint: string | null = null;
    let latestPrompt: string | null = null;
    let latestReply: LatestReplySummary | null = null;
    let hasReplyForLatestPrompt = false;
    let dispatchedWorkInCurrentTurn: boolean | undefined;
    let swarmConcluded: boolean | undefined;
    let currentProgress: string | null = null;
    let goalProgress: GoalProgress | null = null;
    let stepCount: number | null = null;
    let lastModifiedMs: number | null = raw.startedAt ?? null;
    let lastPromptAtMs: number | null = null;
    let transcriptSource: StandaloneTranscriptSource = 'none';
    let transcriptPath: string | null = raw.transcriptPath ?? null;

    if (isAgyAgentKind(agentKind) && raw.agy) {
      const rec = raw.agy;
      conversationId = (rec.conversationId?.trim().toLowerCase() || directConvId) ?? null;
      if (conversationId && claimedConversationIds.has(conversationId)) {
        continue;
      }
      if (conversationId) {
        claimedConversationIds.add(conversationId);
      }

      transcriptSource = 'agy';
      transcriptPath = rec.transcriptPath ?? transcriptPath;
      isRunning = rec.status === 'CASCADE_RUN_STATUS_RUNNING';
      stepCount = typeof rec.stepCount === 'number' ? rec.stepCount : 0;

      const steps: GoalStepItem[] = (rec.steps ?? [])
        .filter((s): s is { title: string; status?: string } => typeof s?.title === 'string' && s.title.trim().length > 0)
        .map((s) => ({
          title: s.title.trim(),
          status: (['pending', 'in_progress', 'done', 'skipped', 'failed'].includes(String(s.status))
            ? String(s.status)
            : 'pending') as GoalStepStatus,
        }));
      const totalSteps = steps.length;
      const doneSteps = steps.filter((s) => s.status === 'done' || s.status === 'skipped').length;
      const hasUnfinished = steps.some((s) => s.status === 'in_progress' || s.status === 'pending');
      const currentStep =
        steps.find((s) => s.status === 'in_progress')?.title ??
        steps.find((s) => s.status === 'pending')?.title ??
        null;
      const percent = totalSteps > 0 ? Math.round((doneSteps / totalSteps) * 100) : null;

      const hasSummaryStatus = Boolean(rec.status);
      let scheduleInfo: GoalProgress['scheduleInfo'] = null;
      if (rec.schedule && Boolean(rec.notFullyIdle)) {
        const cron =
          typeof rec.schedule.cron === 'string' && rec.schedule.cron.trim()
            ? rec.schedule.cron.replace(/^"|"$/g, '').trim()
            : null;
        const durNum = Number.parseFloat(String(rec.schedule.dur ?? '').replace(/^"|"$/g, ''));
        const createdAtMs = parseAgyTimestamp(rec.schedule.createdAt);
        if (cron) {
          const expectedIntervalMs = estimateCronMaxIntervalMs(cron);
          const cronElapsedMs =
            createdAtMs !== null ? Math.max(0, now - createdAtMs) : 0;
          const cronHardStale =
            createdAtMs !== null &&
            cronElapsedMs > Math.max(expectedIntervalMs * 3 + 60 * 60_000, 6 * 60 * 60_000);
          if (!cronHardStale) {
            scheduleInfo = {
              kind: 'cron',
              intervalText: `Cron ${cron}`,
              prompt: rec.schedule.prompt ?? null,
              nextWakeAt: null,
            };
          }
        } else if (Number.isFinite(durNum) && durNum > 0) {
          const timerHardExpired =
            createdAtMs !== null && now > createdAtMs + durNum * 1000 + 120_000;
          if (!timerHardExpired) {
            scheduleInfo = {
              kind: 'timer',
              intervalText:
                durNum < 60
                  ? `每 ${Math.round(durNum)}s`
                  : durNum < 3600
                    ? `每 ${Math.round(durNum / 60)} 分钟`
                    : `每 ${(durNum / 3600).toFixed(1).replace(/\.0$/, '')} 小时`,
              prompt: rec.schedule.prompt ?? null,
              nextWakeAt: createdAtMs !== null ? createdAtMs + durNum * 1000 : null,
            };
          }
        }
      }

      const swarmActive = Boolean(rec.swarm && (rec.swarm.activeWorkers ?? 0) > 0);
      const parsedMod = parseAgyTimestamp(rec.lastModified);
      lastModifiedMs = parsedMod ?? lastModifiedMs;
      const transcriptPromptMs = parseAgyTimestamp(rec.latestPromptAt);
      const dbUserInputMs = parseAgyTimestamp(rec.lastUserInput);
      lastPromptAtMs =
        transcriptPromptMs !== null && dbUserInputMs !== null
          ? Math.abs(dbUserInputMs - transcriptPromptMs) <= 2000
            ? dbUserInputMs
            : transcriptPromptMs
          : transcriptPromptMs ?? dbUserInputMs;
      const isFresh = lastModifiedMs !== null && now - lastModifiedMs <= 60 * 60 * 1000;
      const allowNotFullyIdleFallback = !rec.swarmConcluded && !rec.hasCleanFinalReply;
      isMonitoring =
        !isRunning &&
        (Boolean(scheduleInfo) ||
          swarmActive ||
          Boolean(rec.notFullyIdle && rec.hasRunningBg && isFresh) ||
          Boolean(rec.notFullyIdle && allowNotFullyIdleFallback && isFresh) ||
          Boolean(rec.isGoal && hasUnfinished && !hasSummaryStatus && isFresh && !rec.hasCleanFinalReply));

      if (
        isMonitoring ||
        (isRunning && (rec.isGoal || totalSteps > 0 || swarmActive)) ||
        (totalSteps > 0 && (rec.isGoal || isFresh))
      ) {
        const mode: GoalWorkMode = rec.isGoal
          ? 'goal'
          : swarmActive
            ? 'swarm'
            : totalSteps > 0
              ? 'goal'
              : scheduleInfo
                ? 'schedule'
                : 'background';
        const active = isRunning || isMonitoring;
        const phaseLabel = !active
          ? totalSteps > 0
            ? `已完成 ${doneSteps}/${totalSteps} 步`
            : '已完成'
          : swarmActive && rec.swarm
            ? `Swarm 协作中 · ${rec.swarm.activeWorkers}/${rec.swarm.totalWorkers} 成员`
            : scheduleInfo && totalSteps > 0
              ? `Goal 巡检 · ${doneSteps}/${totalSteps} 步 · ${scheduleInfo.intervalText}`
              : scheduleInfo
                ? `定时监督中 · ${scheduleInfo.intervalText}`
                : totalSteps > 0 && currentStep
                  ? `Goal ${doneSteps}/${totalSteps} 步 · ${currentStep}`
                  : 'Goal 持续监督中';

        goalProgress = {
          mode,
          active,
          goalTitle: rec.goalTitle ?? rec.swarm?.title ?? null,
          phaseLabel: phaseLabel.slice(0, 120),
          steps,
          doneSteps,
          totalSteps,
          percent,
          currentStep,
          scheduleInfo,
          swarmInfo: rec.swarm
            ? {
                title: rec.swarm.title ?? 'Swarm',
                activeWorkers: rec.swarm.activeWorkers ?? 1,
                totalWorkers: rec.swarm.totalWorkers ?? 1,
                postCount: rec.swarm.postCount ?? 0,
              }
            : null,
          updatedAt: lastModifiedMs ?? now,
        };
      }

      waitingForUser = Boolean(rec.waitingForUser);
      promptHint = rec.promptHint?.trim() || null;

      if (rec.latestReply?.text) {
        const capMs = parseAgyTimestamp(rec.latestReply.createdAt) ?? lastModifiedMs ?? now;
        latestReply = {
          format: 'markdown',
          preview: buildCompactPreview(rec.latestReply.text, 3, 240),
          fullText: rec.latestReply.text,
          capturedAt: capMs,
          promptHint: waitingForUser ? promptHint : null,
        };
      }
      latestPrompt = rec.latestPrompt?.trim() || null;
      hasReplyForLatestPrompt =
        typeof rec.hasReplyForLatestPrompt === 'boolean'
          ? rec.hasReplyForLatestPrompt
          : latestReply !== null;
      dispatchedWorkInCurrentTurn = Boolean(rec.dispatchedWorkInCurrentTurn);
      swarmConcluded = Boolean(rec.swarmConcluded);

      const toolProgress = rec.latestTool?.name
        ? formatToolCallProgress(rec.latestTool.name, rec.latestTool.args ?? null)
        : null;
      const thoughtProgress =
        !toolProgress && typeof rec.latestThought === 'string'
          ? (() => {
              const sn = cleanSingleLineText(rec.latestThought, 110);
              return sn ? `思考中：${sn}` : null;
            })()
          : null;
      const rawProgress = toolProgress ?? thoughtProgress;
      const goalOrSwarmProgress =
        swarmActive && rec.swarm
          ? `Swarm 协作中 · ${rec.swarm.activeWorkers ?? 1}/${rec.swarm.totalWorkers ?? 1} 成员`
          : goalProgress?.currentStep ?? (goalProgress?.active ? goalProgress.phaseLabel : null);

      if (!hasReplyForLatestPrompt || isRunning || isMonitoring) {
        const parts: string[] = [];
        if (rawProgress) parts.push(rawProgress);
        if (
          goalOrSwarmProgress &&
          !parts.some((p) => p.includes(goalOrSwarmProgress) || goalOrSwarmProgress.includes(p))
        ) {
          parts.push(goalOrSwarmProgress);
        }
        if (parts.length > 0) {
          currentProgress = parts.slice(0, 2).join('\n');
        } else if (waitingForUser && promptHint) {
          currentProgress = `等待确认：${promptHint}`;
        } else if (rec.hasRunningBg && rec.notFullyIdle && isFresh) {
          currentProgress = '后台任务执行中...';
        } else if (isRunning) {
          currentProgress = '正在思考并处理中...';
        } else if (isMonitoring) {
          currentProgress = goalProgress?.phaseLabel ?? '持续监督中...';
        }
      }

      sessionTitle = formatFallbackTitle(rec.title, latestPrompt);
    } else if (agentKind === 'claude' && raw.claude) {
      const rec = raw.claude;
      conversationId = rec.sessionId?.trim() || directConvId;
      if (conversationId && claimedConversationIds.has(conversationId.toLowerCase())) {
        continue;
      }
      if (conversationId) claimedConversationIds.add(conversationId.toLowerCase());

      transcriptSource = 'claude';
      transcriptPath = rec.transcriptPath ?? transcriptPath;
      model = rec.model?.trim() || null;
      isRunning = Boolean(rec.isRunning);
      stepCount = typeof rec.turnCount === 'number' ? rec.turnCount : null;
      lastModifiedMs =
        typeof rec.lastModifiedMs === 'number' && rec.lastModifiedMs > 0
          ? rec.lastModifiedMs
          : lastModifiedMs;
      lastPromptAtMs =
        typeof rec.latestPromptAtMs === 'number' && rec.latestPromptAtMs > 0
          ? rec.latestPromptAtMs
          : null;
      latestPrompt = rec.latestPrompt?.trim() || null;
      if (rec.latestReply?.text) {
        latestReply = {
          format: 'markdown',
          preview: buildCompactPreview(rec.latestReply.text, 3, 240),
          fullText: rec.latestReply.text,
          capturedAt: rec.latestReply.tsMs || lastModifiedMs || now,
        };
      }
      hasReplyForLatestPrompt =
        typeof rec.hasReplyForLatestPrompt === 'boolean'
          ? rec.hasReplyForLatestPrompt
          : latestReply !== null;
      if (!hasReplyForLatestPrompt || isRunning) {
        currentProgress = rec.latestTool?.name
          ? formatToolCallProgress(rec.latestTool.name, rec.latestTool.args ?? null)
          : isRunning
            ? '正在思考并处理中...'
            : null;
      }
      sessionTitle = formatFallbackTitle(rec.title, latestPrompt);
    } else if (agentKind === 'codex' && raw.codex) {
      const rec = raw.codex;
      conversationId = rec.sessionId?.trim() || directConvId;
      if (conversationId && claimedConversationIds.has(conversationId.toLowerCase())) {
        continue;
      }
      if (conversationId) claimedConversationIds.add(conversationId.toLowerCase());

      transcriptSource = 'codex';
      transcriptPath = rec.transcriptPath ?? transcriptPath;
      model = rec.model?.trim() || null;
      isRunning = Boolean(rec.isRunning);
      stepCount = typeof rec.turnCount === 'number' ? rec.turnCount : null;
      lastModifiedMs =
        typeof rec.lastModifiedMs === 'number' && rec.lastModifiedMs > 0
          ? rec.lastModifiedMs
          : lastModifiedMs;
      lastPromptAtMs =
        typeof rec.latestPromptAtMs === 'number' && rec.latestPromptAtMs > 0
          ? rec.latestPromptAtMs
          : null;
      latestPrompt = rec.latestPrompt?.trim() || null;
      if (rec.latestReply?.text) {
        latestReply = {
          format: 'markdown',
          preview: buildCompactPreview(rec.latestReply.text, 3, 240),
          fullText: rec.latestReply.text,
          capturedAt: rec.latestReply.tsMs || lastModifiedMs || now,
        };
      }
      hasReplyForLatestPrompt =
        typeof rec.hasReplyForLatestPrompt === 'boolean'
          ? rec.hasReplyForLatestPrompt
          : latestReply !== null;
      if (!hasReplyForLatestPrompt || isRunning) {
        currentProgress = rec.latestTool?.name
          ? formatToolCallProgress(rec.latestTool.name, rec.latestTool.args ?? null)
          : isRunning
            ? '正在思考并处理中...'
            : null;
      }
      sessionTitle = formatFallbackTitle(rec.title, latestPrompt);
    } else {
      if (conversationId && claimedConversationIds.has(conversationId.toLowerCase())) {
        continue;
      }
      if (conversationId) claimedConversationIds.add(conversationId.toLowerCase());
    }

    const paneId = makeStandalonePaneId(raw.pid);
    const meta: StandalonePaneMeta = {
      pid: raw.pid,
      ppid: raw.ppid,
      tty,
      terminalApp: terminal.terminalApp,
      terminalLabel: terminal.terminalLabel,
      cmdline,
      startedAt: raw.startedAt ?? null,
      transcriptSource,
      canSendInput: false,
    };

    const session: StandaloneAgentSession = {
      paneId,
      pid: raw.pid,
      ppid: raw.ppid,
      agentKind,
      ...(agyVariant ? { agyVariant } : {}),
      currentCommand,
      cwd: raw.cwd || '',
      conversationId,
      sessionTitle,
      model,
      isRunning,
      isMonitoring,
      waitingForUser,
      promptHint,
      latestPrompt,
      latestReply,
      hasReplyForLatestPrompt,
      ...(dispatchedWorkInCurrentTurn !== undefined ? { dispatchedWorkInCurrentTurn } : {}),
      ...(swarmConcluded !== undefined ? { swarmConcluded } : {}),
      currentProgress,
      goalProgress,
      stepCount,
      lastModifiedMs,
      lastPromptAtMs,
      meta,
    };

    sessions.push(session);
    cachedByPid.set(raw.pid, { session, transcriptPath });
  }

  return { sessions, cachedByPid };
}

/**
 * Converts the raw JSONL transcript tail fetched from a remote SSH host into the
 * exact `StandaloneTranscriptResponse` consumed by `StandaloneConversationView`,
 * reusing the same local `agy` / `claude` / `codex` parsers with zero duplication.
 */
export function buildRemoteStandaloneTranscriptResponse(opts: {
  paneKey: string;
  paneId: string;
  cached?: CachedRemoteStandaloneSession | null;
  pane?: PaneInfo | null;
  payload: RemoteStandaloneTranscriptPayload;
  maxTurns?: number;
  now?: number;
}): StandaloneTranscriptResponse {
  const { paneKey, paneId, cached, pane, payload } = opts;
  const maxTurns = opts.maxTurns ?? 40;
  const now = opts.now ?? Date.now();
  const parsedPid = parseStandalonePaneId(paneId)?.pid ?? cached?.session.pid ?? pane?.pid ?? 0;

  const baseMeta: StandalonePaneMeta =
    cached?.session.meta ??
    pane?.standaloneMeta ?? {
      pid: parsedPid,
      ppid: 0,
      tty: null,
      terminalApp: 'remote-shell',
      terminalLabel: 'Remote Shell',
      cmdline: pane?.currentCommand ?? '',
      startedAt: null,
      transcriptSource: 'none',
      canSendInput: false,
    };

  const agentType: AgentKind = cached?.session.agentKind ?? pane?.agentKind ?? 'generic_agent';
  const cwd = cached?.session.cwd ?? pane?.currentPath ?? '';
  const source: StandaloneTranscriptSource =
    payload.found && payload.source ? payload.source : baseMeta.transcriptSource ?? 'none';

  let turns: ConversationTurnItem[] = [];
  let totalTurns = 0;
  let truncated = false;
  let model: string | null = cached?.session.model ?? null;
  let sessionTitle: string | null =
    payload.title?.trim() || cached?.session.sessionTitle || pane?.conversationTitle || null;
  let conversationId: string | null =
    payload.conversationId?.trim() || cached?.session.conversationId || pane?.conversationId || null;

  const rawText = typeof payload.text === 'string' ? payload.text : '';
  const mtimeMs =
    typeof payload.mtimeMs === 'number' && Number.isFinite(payload.mtimeMs) && payload.mtimeMs > 0
      ? payload.mtimeMs
      : null;

  if (payload.found && rawText.trim().length > 0) {
    if (source === 'agy') {
      const isCurrentlyRunning = Boolean(
        payload.isRunning ?? cached?.session.isRunning ?? pane?.status === 'running'
      );
      const parsed = parseAgyTranscriptTurns(rawText, {
        maxTurns,
        isCurrentlyRunning,
      });
      turns = parsed.turns;
      totalTurns = parsed.totalTurns;
      truncated = Boolean(payload.truncatedHead) || totalTurns > turns.length;
    } else if (source === 'claude') {
      const parsed = parseClaudeTranscriptTurns(rawText, {
        maxTurns,
        mtimeMs,
        now,
        tailTruncated: Boolean(payload.truncatedHead),
      });
      turns = parsed.turns;
      totalTurns = parsed.totalTurns;
      truncated = parsed.truncated;
      model = parsed.model ?? model;
      sessionTitle = parsed.sessionTitle ?? sessionTitle;
      conversationId = parsed.sessionId ?? conversationId;
    } else if (source === 'codex') {
      const parsed = parseCodexTranscriptTurns(rawText, {
        maxTurns,
        mtimeMs,
        now,
        tailTruncated: Boolean(payload.truncatedHead),
      });
      turns = parsed.turns;
      totalTurns = parsed.totalTurns;
      truncated = parsed.truncated;
      model = parsed.model ?? model;
      sessionTitle = parsed.sessionTitle ?? sessionTitle;
      conversationId = parsed.sessionId ?? conversationId;
    }
  }

  return {
    paneKey,
    conversationId,
    sessionTitle,
    model,
    cwd,
    agentType,
    totalTurns,
    truncated,
    turns,
    updatedAt: mtimeMs ?? now,
    terminalApp: baseMeta.terminalApp,
    terminalLabel: baseMeta.terminalLabel,
    pid: baseMeta.pid,
    tty: baseMeta.tty,
    transcriptSource: source,
    standaloneMeta: {
      ...baseMeta,
      transcriptSource: source,
    },
  };
}

/**
 * Self-contained read-only Python 3 script run over the existing SSH ControlMaster
 * to discover non-tmux standalone AI CLI processes on a remote Linux host and collect
 * lightweight enrichment (Agy / Claude / Codex) in a single round-trip.
 */
export const REMOTE_STANDALONE_SCAN_SCRIPT = [
  'import datetime, glob, json, os, re, sqlite3, sys, time',
  'cfg = json.loads(sys.argv[1]) if len(sys.argv) > 1 else {}',
  'tmux_pids = set(int(x) for x in (cfg.get("tmuxPids") or []) if str(x).isdigit())',
  'claimed_cids = set(str(x).lower() for x in (cfg.get("claimedConvIds") or []) if x)',
  'my_uid = os.getuid()',
  'my_pid = os.getpid()',
  'btime = 0',
  'try:',
  '  for ln in open("/proc/stat", "r", errors="ignore"):',
  '    if ln.startswith("btime "): btime = int(ln.split()[1]); break',
  'except Exception: pass',
  'try: clk = os.sysconf("SC_CLK_TCK")',
  'except Exception: clk = 100',
  'procs = {}',
  'for name in os.listdir("/proc"):',
  '  if not name.isdigit(): continue',
  '  pid = int(name)',
  '  if pid == my_pid: continue',
  '  pdir = f"/proc/{pid}"',
  '  try:',
  '    if os.stat(pdir).st_uid != my_uid: continue',
  '    raw_cmd = open(f"{pdir}/cmdline", "rb").read()',
  '    if not raw_cmd: continue',
  '    args = [a.decode("utf-8", "ignore") for a in raw_cmd.split(b"\\x00") if a]',
  '    if not args: continue',
  '    raw_st = open(f"{pdir}/stat", "r", errors="ignore").read()',
  '    lp, rp = raw_st.find("("), raw_st.rfind(")")',
  '    if lp < 0 or rp <= lp: continue',
  '    comm = raw_st[lp+1:rp]',
  '    rest = raw_st[rp+2:].split()',
  '    if len(rest) < 20: continue',
  '    ppid = int(rest[1])',
  '    tty_nr = int(rest[4])',
  '    st_ticks = int(rest[19])',
  '    procs[pid] = (ppid, comm, tty_nr, st_ticks, args)',
  '  except Exception: continue',
  'CAND_RE = re.compile(r"(?:^|[\\s/\\\\])(agy(?:[2-9]|[1-9]\\d+)?|claude(?:-code)?|codex|opencode|aider|goose|cline|roo-code|kimi-cli|qwen-code|gemini-cli|amp-cli)(?:\\b|[\\s.=_-])|antigravity|@anthropic-ai/claude-code|@openai/codex", re.I)',
  'PRES_RE = re.compile(r"/presence/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\\.lock$", re.I)',
  'CONV_RE = re.compile(r"--(?:conversation|resume|session-id)(?:=|\\s+)([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})", re.I)',
  'PTS_RE = re.compile(r"^/dev/(pts/\\d+|tty\\d+)$")',
  'ENV_KEYS = {"TERM_PROGRAM","VSCODE_IPC_HOOK_CLI","VSCODE_GIT_ASKPASS_NODE","SSH_TTY","SSH_CONNECTION","STY","KITTY_WINDOW_ID","GNOME_TERMINAL_SCREEN","GNOME_TERMINAL_SERVICE","WEZTERM_PANE","ALACRITTY_SOCKET","KONSOLE_VERSION","TMUX","HOME","SWITCH_AGY_PROFILE"}',
  'SWARM_TOOLS = {"swarm","swarm_wait","post_message","read_board"}',
  'SWARM_NON_DISPATCH_ACTIONS = {"status","models","kill","title"}',
  'WORK_DISPATCH_TOOLS = {"invoke_subagent","run_workflow","schedule","start_feishu_goal","send_message"}',
  'WAITING_TOOLS = {"ask_question","ask_user","ask_user_question","request_user_input","notify_user"}',
  'DONE_RE = re.compile(r"^(?:@all\\s+)?\\[done\\](?:\\s|$)", re.I)',
  'SYS_ONLY_RE = re.compile(r"<SYSTEM_MESSAGE>|<CONTEXT_SUMMARY>|<environment_context>|<INSTRUCTIONS>|<local-command-caveat>|^#\\s*AGENTS\\.md\\s+instructions|^The following is a <SYSTEM_MESSAGE>|^\\[Message\\]\\s+timestamp=|^\\[board\\]\\s+", re.I)',
  'def clean_line(s, mx=180):',
  '  s = re.sub(r"</?USER_REQUEST>", "", s, flags=re.I)',
  '  s = re.sub(r"\\s+", " ", s).strip()',
  '  if not s: return None',
  '  return s if len(s) <= mx else s[:mx-1].rstrip() + "…"',
  'def parse_ts_ms(raw):',
  '  if not raw or str(raw).startswith("0001-01-01"): return 0',
  '  s = re.sub(r"\\.(\\d{6})\\d+", r".\\1", str(raw).strip().replace(" ", "T").replace("Z", "+00:00"))',
  '  try: return int(datetime.datetime.fromisoformat(s).timestamp() * 1000)',
  '  except Exception: return 0',
  'def extract_user_prompt(raw):',
  '  if isinstance(raw, list):',
  '    raw = "\\n".join(str(b.get("text") or "").strip() for b in raw if isinstance(b, dict) and b.get("type") not in ("tool_result",) and isinstance(b.get("text"), str))',
  '  if not isinstance(raw, str): return None',
  '  t = raw.strip()',
  '  if not t: return None',
  '  ms = re.findall(r"<USER_REQUEST>([\\s\\S]*?)</USER_REQUEST>", t, re.I)',
  '  if ms: return clean_line(ms[-1], 180)',
  '  if SYS_ONLY_RE.search(t): return None',
  '  t = re.sub(r"<ADDITIONAL_METADATA>[\\s\\S]*?</ADDITIONAL_METADATA>", "", t, flags=re.I)',
  '  t = re.sub(r"<EPHEMERAL_MESSAGE>[\\s\\S]*?</EPHEMERAL_MESSAGE>", "", t, flags=re.I)',
  '  return clean_line(t, 180)',
  'def read_tail(fp, max_b=262144):',
  '  sz = os.path.getsize(fp)',
  '  with open(fp, "rb") as f:',
  '    if sz > max_b: f.seek(sz - max_b)',
  '    raw = f.read().decode("utf-8", "ignore")',
  '  if sz > max_b and "\\n" in raw: raw = raw.split("\\n", 1)[1]',
  '  return raw',
  'def is_tmux_proc(comm, args):',
  '  cl = (comm or "").lower()',
  '  ex = os.path.basename(args[0]).lstrip("-").lower() if args else ""',
  '  return cl == "tmux" or cl.startswith("tmux:") or cl.startswith("tmux ") or ex == "tmux"',
  'home = os.path.expanduser("~")',
  'agy_base_dirs = [os.path.join(home, ".gemini", "antigravity-cli")] + glob.glob(os.path.join(home, ".agy*-home", ".gemini", "antigravity-cli"))',
  'agy_cons = []',
  'for bd in agy_base_dirs:',
  '  dp = os.path.join(bd, "conversation_summaries.db")',
  '  if os.path.exists(dp):',
  '    try: agy_cons.append(sqlite3.connect(f"file:{dp}?mode=ro", uri=True, timeout=1.5))',
  '    except Exception: pass',
  'codex_dbs = sorted(glob.glob(os.path.join(home, ".codex", "state*.sqlite")))',
  'codex_con = None',
  'if codex_dbs:',
  '  try: codex_con = sqlite3.connect(f"file:{codex_dbs[-1]}?mode=ro", uri=True, timeout=1.5)',
  '  except Exception: codex_con = None',
  'def query_agy_sum(cid):',
  '  best, best_ts, best_sc = None, -1.0, -1',
  '  for con in agy_cons:',
  '    try:',
  '      row = con.execute("SELECT title,preview,status,not_fully_idle,step_count,last_modified_time,last_user_input_time FROM conversation_summaries WHERE conversation_id=?", (cid,)).fetchone()',
  '      if not row: continue',
  '      ts = parse_ts_ms(row[5]) / 1000.0',
  '      sc = 3 if row[2] == "CASCADE_RUN_STATUS_RUNNING" else (2 if row[3] else (1 if row[2] else 0))',
  '      if best is None or ts > best_ts + 2.0 or (abs(ts - best_ts) <= 2.0 and sc > best_sc): best, best_ts, best_sc = row, ts, sc',
  '    except Exception: pass',
  '  return best',
  'def enrich_agy(cid):',
  '  s = query_agy_sum(cid)',
  '  item = {"conversationId": cid, "title": s[0] if s else None, "status": s[2] if s else "", "notFullyIdle": bool(s[3]) if s else False, "stepCount": int(s[4]) if s else 0, "lastModified": s[5] if s else None, "lastUserInput": s[6] if s else None, "steps": [], "isGoal": False, "goalTitle": None, "schedule": None, "hasRunningBg": False, "dispatchedWorkInCurrentTurn": False, "hasCleanFinalReply": False, "swarmConcluded": False, "waitingForUser": False, "promptHint": None, "latestReply": None, "latestPrompt": None, "latestPromptAt": None, "hasReplyForLatestPrompt": False, "latestTool": None, "latestThought": None, "swarm": None, "transcriptPath": None}',
  '  bdir = None; best_m = -1.0',
  '  for bd in agy_base_dirs:',
  '    cand = os.path.join(bd, "brain", cid)',
  '    if not os.path.isdir(cand): continue',
  '    mt = 0.0',
  '    for fn in ("transcript_full.jsonl", "transcript.jsonl"):',
  '      tp = os.path.join(cand, ".system_generated", "logs", fn)',
  '      if os.path.exists(tp):',
  '        try: mt = max(mt, os.path.getmtime(tp))',
  '        except Exception: pass',
  '    if bdir is None or mt > best_m: bdir, best_m = cand, mt',
  '  if not bdir: bdir = os.path.join(agy_base_dirs[0], "brain", cid)',
  '  has_swarm_turn = False',
  '  for fn in ("transcript_full.jsonl", "transcript.jsonl"):',
  '    tp = os.path.join(bdir, ".system_generated", "logs", fn)',
  '    if os.path.exists(tp):',
  '      item["transcriptPath"] = tp',
  '      try:',
  '        ents = []',
  '        for ln in read_tail(tp, 262144).splitlines():',
  '          ln = ln.strip()',
  '          if ln.startswith("{"):',
  '            try: ents.append(json.loads(ln))',
  '            except Exception: pass',
  '        if ents:',
  '          le = ents[-1]',
  '          ls = str(le.get("status") or "").upper()',
  '          if any(k in ls for k in ("WAITING","PENDING","APPROVAL")): item["waitingForUser"] = True',
  '          elif le.get("type") == "PLANNER_RESPONSE" and isinstance(le.get("tool_calls"), list):',
  '            for tc in le["tool_calls"]:',
  '              if isinstance(tc, dict) and tc.get("name") in WAITING_TOOLS:',
  '                item["waitingForUser"] = True; item["promptHint"] = str(tc.get("name")); break',
  '        ridx = -1',
  '        for i in range(len(ents)-1, -1, -1):',
  '          e = ents[i]; tp_e = str(e.get("type") or "").upper(); src_e = str(e.get("source") or "").upper()',
  '          if not (tp_e in ("PLANNER_RESPONSE","ASSISTANT","ASSISTANT_RESPONSE") or (not tp_e and src_e == "ASSISTANT")): continue',
  '          c = e.get("content")',
  '          if isinstance(c, list): c = "\\n\\n".join(str(b.get("text") or "").strip() for b in c if isinstance(b, dict) and b.get("type") not in ("thinking","thought","tool_use") and isinstance(b.get("text"), str))',
  '          txt = re.sub(r"<thought>[\\s\\S]*?</thought>", "", c, flags=re.I).strip() if isinstance(c, str) else ""',
  '          if txt: ridx = i; item["latestReply"] = {"text": txt[:16000], "createdAt": e.get("created_at")}; break',
  '        uidx = -1',
  '        for i in range(len(ents)-1, -1, -1):',
  '          e = ents[i]; tp_e = str(e.get("type") or "").upper(); src_e = str(e.get("source") or "").upper()',
  '          if tp_e == "SYSTEM_MESSAGE" or src_e == "SYSTEM": continue',
  '          if not (tp_e in ("USER_INPUT","USER") or src_e in ("USER","USER_EXPLICIT")): continue',
  '          pr = extract_user_prompt(e.get("content"))',
  '          if not pr: continue',
  '          uidx = i; item["latestPrompt"] = pr; item["latestPromptAt"] = e.get("created_at")',
  '          rc = e.get("content") if isinstance(e.get("content"), str) else ""',
  '          if re.search(r"(?:^|\\s)/swarm\\b", rc, re.I): has_swarm_turn = True',
  '          if re.search(r"(?:^|\\s)/goal\\b|<GOAL", rc, re.I): item["isGoal"] = True; item["goalTitle"] = re.sub(r"^/goal\\b\\s*", "", pr, flags=re.I).strip()[:72] or None',
  '          break',
  '        item["hasReplyForLatestPrompt"] = (ridx > uidx) if uidx >= 0 else (ridx >= 0)',
  '        pstart = (ridx + 1) if item["hasReplyForLatestPrompt"] else ((uidx + 1) if uidx >= 0 else max(0, len(ents) - 20))',
  '        for i in range(len(ents)-1, pstart-1, -1):',
  '          e = ents[i]',
  '          if item["latestTool"] is None and isinstance(e.get("tool_calls"), list) and e["tool_calls"]:',
  '            for tc in reversed(e["tool_calls"]):',
  '              if isinstance(tc, dict) and tc.get("name"):',
  '                targs = tc.get("args") or tc.get("arguments") or {}',
  '                if isinstance(targs, str):',
  '                  try: targs = json.loads(targs)',
  '                  except Exception: targs = {}',
  '                comp = {k: (v[:240] if isinstance(v, str) else v) for k, v in (list(targs.items())[:10] if isinstance(targs, dict) else []) if isinstance(v, (str, int, float, bool))}',
  '                item["latestTool"] = {"name": str(tc["name"]), "args": comp}; break',
  '          if item["latestThought"] is None:',
  '            th = e.get("thinking") or e.get("thought")',
  '            if isinstance(th, str) and th.strip(): item["latestThought"] = th.strip()[:200]',
  '          if item["latestTool"] is not None: break',
  '        scan_start = max(0, uidx if uidx >= 0 else len(ents)-60)',
  '        for idx in range(scan_start, len(ents)):',
  '          e = ents[idx]',
  '          etp = str(e.get("type") or "").upper()',
  '          esrc = str(e.get("source") or "").upper()',
  '          if (etp in ("PLANNER_RESPONSE","ASSISTANT","ASSISTANT_RESPONSE") or (not etp and esrc == "ASSISTANT")) and isinstance(e.get("tool_calls"), list):',
  '            for tc in (e.get("tool_calls") or []):',
  '              if not isinstance(tc, dict): continue',
  '              nm = tc.get("name")',
  '              nm_low = str(nm or "").strip().lower()',
  '              args = tc.get("args") or tc.get("arguments") or {}',
  '              if isinstance(args, str):',
  '                try: args = json.loads(args)',
  '                except Exception: args = {}',
  '              if idx > uidx:',
  '                if nm_low == "post_message":',
  '                  pm_txt = str((args.get("text") or args.get("Text") or "") if isinstance(args, dict) else "").strip().strip(\'"\')',
  '                  if DONE_RE.match(pm_txt): item["dispatchedWorkInCurrentTurn"] = False',
  '                  else: item["dispatchedWorkInCurrentTurn"] = True',
  '                elif nm_low in WORK_DISPATCH_TOOLS: item["dispatchedWorkInCurrentTurn"] = True',
  '                elif nm_low == "swarm":',
  '                  act = str((args.get("action") or args.get("Action") or "") if isinstance(args, dict) else "").strip().strip(\'"\').lower()',
  '                  if act not in SWARM_NON_DISPATCH_ACTIONS: item["dispatchedWorkInCurrentTurn"] = True',
  '              if e.get("type") != "PLANNER_RESPONSE": continue',
  '              if nm in SWARM_TOOLS: has_swarm_turn = True',
  '              if nm == "update_steps" and isinstance(args, dict) and "steps" in args:',
  '                st = args["steps"]',
  '                if isinstance(st, str):',
  '                  try: st = json.loads(st)',
  '                  except Exception: st = []',
  '                if isinstance(st, list) and st: item["steps"] = st',
  '              elif nm == "schedule" and isinstance(args, dict):',
  '                item["schedule"] = {"dur": args.get("DurationSeconds"), "cron": args.get("CronExpression"), "prompt": str(args.get("Prompt") or "")[:120], "createdAt": e.get("created_at")}',
  '          elif e.get("type") == "SYSTEM_MESSAGE":',
  '            if isinstance(e.get("content"), str) and "[board]" in e["content"]: has_swarm_turn = True',
  '            if item["schedule"] and not item["schedule"].get("cron"): item["schedule"] = None',
  '        for e in ents[max(scan_start, len(ents)-5):]:',
  '          if e.get("type") == "GENERIC" and str(e.get("status","")).upper() == "RUNNING": item["hasRunningBg"] = True',
  '        if item["hasReplyForLatestPrompt"] and ridx >= 0 and not item["hasRunningBg"]:',
  '          re_e = ents[ridx]',
  '          r_tc = isinstance(re_e.get("tool_calls"), list) and len(re_e["tool_calls"]) > 0',
  '          p_busy = any((isinstance(te.get("tool_calls"), list) and len(te["tool_calls"]) > 0) or (te.get("type") == "GENERIC" and str(te.get("status","")).upper() == "RUNNING") for te in ents[ridx+1:])',
  '          item["hasCleanFinalReply"] = (not r_tc) and (not p_busy)',
  '      except Exception: pass',
  '      break',
  '  mp = os.path.join(bdir, ".system_generated", "swarm", "members.json")',
  '  if os.path.exists(mp):',
  '    try:',
  '      mj = json.load(open(mp))',
  '      title = (mj.get("title") or "").strip()',
  '      ms = [(k, v) for k, v in (mj.get("members") or {}).items() if v.get("role") != "coordinator" and k != "coordinator"]',
  '      live = [(k, v) for k, v in ms if not v.get("killed") and str(v.get("phase","")).upper() != "KILLED"]',
  '      live_nm = [(k, v) for k, v in live if k != "monitor"]',
  '      killed_nm = sum(1 for k, v in ms if k != "monitor" and (v.get("killed") or str(v.get("phase","")).upper() == "KILLED"))',
  '      db_checked = working_all = working_nm = wm_working_nm = 0',
  '      for k, v in live:',
  '        if k != "monitor" and str(v.get("wake_mode") or "").strip().lower() == "working": wm_working_nm += 1',
  '        wcid = str(v.get("conversation_id") or "").strip()',
  '        if not wcid: continue',
  '        ws = query_agy_sum(wcid)',
  '        if ws:',
  '          if k != "monitor": db_checked += 1',
  '          if ws[2] == "CASCADE_RUN_STATUS_RUNNING" or bool(ws[3]):',
  '            working_all += 1',
  '            if k != "monitor": working_nm += 1',
  '      bp = os.path.join(bdir, ".system_generated", "swarm", "board.jsonl")',
  '      bmt, post_cnt, concluded = None, 0, False',
  '      if os.path.exists(bp):',
  '        try:',
  '          bmt = os.path.getmtime(bp)',
  '          blines = [l for l in open(bp, encoding="utf-8", errors="ignore") if l.strip()]',
  '          post_cnt = len(blines)',
  '          rec = []',
  '          for l in blines[-32:]:',
  '            try: rec.append(json.loads(l))',
  '            except Exception: pass',
  '          cidx = -1',
  '          for i in range(len(rec)-1, -1, -1):',
  '            if rec[i].get("agent") == "coordinator":',
  '              cidx = i',
  '              if rec[i].get("kind") != "brief" and DONE_RE.match(str(rec[i].get("text") or "").strip()): concluded = True',
  '              break',
  '          if concluded and cidx >= 0:',
  '            for r in rec[cidx+1:]:',
  '              if r.get("kind") == "brief": concluded = False; break',
  '        except Exception: pass',
  '      engaged = item["notFullyIdle"] or (item["status"] == "CASCADE_RUN_STATUS_RUNNING" and has_swarm_turn)',
  '      now_t = time.time()',
  '      sact = False',
  '      if len(live_nm) > 0 and not concluded:',
  '        wm_act = (wm_working_nm > 0) and engaged',
  '        if db_checked > 0: sact = (working_nm > 0) or wm_act or (bmt is not None and (now_t - bmt) <= 600 and engaged)',
  '        else: sact = wm_act or (bmt is not None and (now_t - bmt) <= 900 and engaged)',
  '        if sact:',
  '          eff_w = max(working_all, wm_working_nm)',
  '          item["swarm"] = {"title": title or "Swarm", "activeWorkers": eff_w if eff_w > 0 else len(live_nm), "totalWorkers": len(live) if len(live) > 0 else len(ms), "postCount": post_cnt}',
  '      all_nm_killed = (killed_nm > 0 and len(live_nm) == 0)',
  '      item["swarmConcluded"] = bool((concluded or all_nm_killed) and not sact)',
  '    except Exception: pass',
  '  return item',
  'claimed_files = set()',
  'def enrich_claude(cwd, started_ms, direct_cid):',
  '  base = os.path.join(home, ".claude", "projects")',
  '  if not cwd or not os.path.isdir(base): return None',
  '  cands = list(dict.fromkeys([re.sub(r"[^a-zA-Z0-9-]", "-", cwd), cwd.replace("/", "-"), re.sub(r"[/_.\\s]", "-", cwd)]))',
  '  pdir = None',
  '  for nm in cands:',
  '    full = os.path.join(base, nm)',
  '    if os.path.isdir(full): pdir = full; break',
  '  if not pdir: return None',
  '  files = []',
  '  for fn in os.listdir(pdir):',
  '    if not fn.endswith(".jsonl"): continue',
  '    fp = os.path.join(pdir, fn)',
  '    if fp in claimed_files: continue',
  '    try: files.append((os.path.getmtime(fp), fp))',
  '    except Exception: pass',
  '  if not files: return None',
  '  files.sort(reverse=True)',
  '  chosen = None',
  '  if direct_cid:',
  '    for _, fp in files:',
  '      if direct_cid in os.path.basename(fp).lower(): chosen = fp; break',
  '  if not chosen:',
  '    if started_ms:',
  '      for mt, fp in files:',
  '        if mt * 1000 >= started_ms - 60000: chosen = fp; break',
  '    if not chosen: chosen = files[0][1]',
  '  claimed_files.add(chosen)',
  '  try:',
  '    mtime_ms = int(os.path.getmtime(chosen) * 1000)',
  '    ents = []',
  '    for ln in read_tail(chosen, 196608).splitlines():',
  '      ln = ln.strip()',
  '      if ln.startswith("{"):',
  '        try: ents.append(json.loads(ln))',
  '        except Exception: pass',
  '    sid = title = model = lprompt = lreply = ltool = None; lprompt_ts = 0; lreply_ts = 0; uidx = ridx = -1; turns = 0; pending_tools = set(); last_kind = None',
  '    for i, e in enumerate(ents):',
  '      if not sid and isinstance(e.get("sessionId"), str): sid = e["sessionId"]',
  '      for tk in ("aiTitle","title","summary"):',
  '        if isinstance(e.get(tk), str) and e[tk].strip(): title = e[tk].strip()',
  '      msg = e.get("message") if isinstance(e.get("message"), dict) else {}',
  '      if isinstance(msg.get("model"), str) and msg["model"].strip(): model = msg["model"].strip()',
  '      tp = e.get("type"); role = msg.get("role")',
  '      if tp == "user" or role == "user":',
  '        c = msg.get("content")',
  '        if isinstance(c, list):',
  '          for b in c:',
  '            if isinstance(b, dict) and b.get("type") == "tool_result" and b.get("tool_use_id"): pending_tools.discard(b["tool_use_id"]); last_kind = "tool_result"',
  '        pr = extract_user_prompt(c)',
  '        if pr: uidx = i; lprompt = pr; lprompt_ts = parse_ts_ms(e.get("timestamp")) or lprompt_ts; turns += 1; last_kind = "user"',
  '      elif tp == "assistant" or role == "assistant":',
  '        c = msg.get("content")',
  '        txts = []',
  '        if isinstance(c, str) and c.strip(): txts.append(c.strip())',
  '        elif isinstance(c, list):',
  '          for b in c:',
  '            if not isinstance(b, dict): continue',
  '            bt = b.get("type")',
  '            if bt == "text" and isinstance(b.get("text"), str) and b["text"].strip(): txts.append(b["text"].strip())',
  '            elif bt == "tool_use" and b.get("name"):',
  '              if b.get("id"): pending_tools.add(b["id"])',
  '              inp = b.get("input") if isinstance(b.get("input"), dict) else {}',
  '              ltool = {"name": str(b["name"]), "args": {k: v[:200] for k, v in list(inp.items())[:6] if isinstance(v, str)}}',
  '              last_kind = "tool_use"',
  '        if txts: ridx = i; lreply = "\\n\\n".join(txts)[:16000]; lreply_ts = parse_ts_ms(e.get("timestamp")) or mtime_ms; last_kind = "assistant_text"',
  '    has_reply = (ridx > uidx) if uidx >= 0 else (ridx >= 0)',
  '    age_ms = int(time.time() * 1000) - mtime_ms',
  '    is_run = (age_ms <= 6000) or (len(pending_tools) > 0 and age_ms <= 300000) or (not has_reply and last_kind in ("user","tool_use","tool_result") and age_ms <= 120000)',
  '    return {"sessionId": sid, "title": title, "model": model, "isRunning": is_run, "latestPrompt": lprompt, "latestPromptAtMs": lprompt_ts if lprompt_ts > 0 else None, "latestReply": {"text": lreply, "tsMs": lreply_ts} if lreply else None, "hasReplyForLatestPrompt": has_reply, "latestTool": ltool if not has_reply else None, "lastModifiedMs": mtime_ms, "turnCount": turns, "transcriptPath": chosen}',
  '  except Exception: return None',
  'def enrich_codex(cwd, started_ms):',
  '  ncwd = os.path.realpath(os.path.expanduser(cwd)) if cwd and os.path.exists(os.path.expanduser(cwd)) else (cwd or "").rstrip("/")',
  '  rname = rpath = None',
  '  if codex_con is not None and ncwd:',
  '    try:',
  '      for row in codex_con.execute("SELECT name, rollout_path FROM threads WHERE cwd=? ORDER BY updated_at DESC LIMIT 8", (ncwd,)).fetchall():',
  '        if row and row[1] and os.path.exists(row[1]) and row[1] not in claimed_files: rname, rpath = row[0], row[1]; break',
  '    except Exception: pass',
  '  if not rpath:',
  '    sdir = os.path.join(home, ".codex", "sessions")',
  '    if os.path.isdir(sdir):',
  '      cfiles = []',
  '      for fp in glob.glob(os.path.join(sdir, "*", "*", "*", "*.jsonl")):',
  '        if fp in claimed_files: continue',
  '        try: cfiles.append((os.path.getmtime(fp), fp))',
  '        except Exception: pass',
  '      cfiles.sort(reverse=True)',
  '      for _, fp in cfiles[:24]:',
  '        try:',
  '          first_ln = open(fp, "r", encoding="utf-8", errors="ignore").readline().strip()',
  '          if not first_ln.startswith("{"): continue',
  '          j = json.loads(first_ln)',
  '          pl = j.get("payload") if isinstance(j.get("payload"), dict) else {}',
  '          fcwd = str(pl.get("cwd") or "").rstrip("/")',
  '          if ncwd and fcwd and os.path.realpath(fcwd) == ncwd: rpath = fp; break',
  '        except Exception: pass',
  '  if not rpath: return None',
  '  claimed_files.add(rpath)',
  '  try:',
  '    mtime_ms = int(os.path.getmtime(rpath) * 1000)',
  '    ents = []',
  '    for ln in read_tail(rpath, 196608).splitlines():',
  '      ln = ln.strip()',
  '      if ln.startswith("{"):',
  '        try: ents.append(json.loads(ln))',
  '        except Exception: pass',
  '    sid = model = lprompt = lreply = ltool = None; lprompt_ts = 0; lreply_ts = 0; uidx = ridx = -1; turns = 0; active_task = None; pending_calls = set()',
  '    for i, e in enumerate(ents):',
  '      tp = e.get("type"); pl = e.get("payload") if isinstance(e.get("payload"), dict) else {}',
  '      ets = parse_ts_ms(e.get("timestamp"))',
  '      if tp == "session_meta":',
  '        if isinstance(pl.get("id"), str): sid = pl["id"]',
  '      elif tp == "turn_context" and isinstance(pl.get("model"), str): model = pl["model"]',
  '      elif tp == "event_msg":',
  '        pt = pl.get("type")',
  '        if pt == "task_started": active_task = True',
  '        elif pt in ("task_complete","turn_aborted"): active_task = False; pending_calls.clear()',
  '        elif pt == "user_message":',
  '          pr = extract_user_prompt(pl.get("message"))',
  '          if pr: uidx = i; lprompt = pr; lprompt_ts = ets or lprompt_ts; turns += 1',
  '        elif pt == "agent_message":',
  '          txt = str(pl.get("message") or "").strip()',
  '          if txt: ridx = i; lreply = txt[:16000]; lreply_ts = ets or mtime_ms',
  '      elif tp == "response_item":',
  '        pt = pl.get("type")',
  '        if pt == "message" and pl.get("role") == "user":',
  '          cs = pl.get("content") or []',
  '          txt = "\\n".join(str(b.get("text") or "").strip() for b in cs if isinstance(b, dict) and b.get("type") in ("input_text","text") and isinstance(b.get("text"), str))',
  '          pr = extract_user_prompt(txt)',
  '          if pr: uidx = i; lprompt = pr; lprompt_ts = ets or lprompt_ts; turns += 1',
  '        elif pt == "message" and pl.get("role") == "assistant":',
  '          cs = pl.get("content") or []',
  '          txt = "\\n\\n".join(str(b.get("text") or "").strip() for b in cs if isinstance(b, dict) and b.get("type") in ("output_text","text") and isinstance(b.get("text"), str)).strip()',
  '          if txt: ridx = i; lreply = txt[:16000]; lreply_ts = ets or mtime_ms',
  '        elif pt in ("function_call","custom_tool_call") and pl.get("name"):',
  '          if pl.get("call_id"): pending_calls.add(pl["call_id"])',
  '          targs = pl.get("arguments") or pl.get("input") or {}',
  '          if isinstance(targs, str):',
  '            try: targs = json.loads(targs)',
  '            except Exception: targs = {}',
  '          comp = {k: v[:200] for k, v in (list(targs.items())[:6] if isinstance(targs, dict) else []) if isinstance(v, str)}',
  '          ltool = {"name": str(pl["name"]), "args": comp}',
  '        elif pt in ("function_call_output","custom_tool_call_output") and pl.get("call_id"): pending_calls.discard(pl["call_id"])',
  '    has_reply = (ridx > uidx) if uidx >= 0 else (ridx >= 0)',
  '    age_ms = int(time.time() * 1000) - mtime_ms',
  '    is_run = (active_task is True and age_ms <= 300000) or (len(pending_calls) > 0 and age_ms <= 300000) or (not has_reply and age_ms <= 120000) or (age_ms <= 6000)',
  '    return {"sessionId": sid, "title": rname, "model": model, "isRunning": is_run, "latestPrompt": lprompt, "latestPromptAtMs": lprompt_ts if lprompt_ts > 0 else None, "latestReply": {"text": lreply, "tsMs": lreply_ts} if lreply else None, "hasReplyForLatestPrompt": has_reply, "latestTool": ltool if not has_reply else None, "lastModifiedMs": mtime_ms, "turnCount": turns, "transcriptPath": rpath}',
  '  except Exception: return None',
  'cands = []',
  'try:',
  '  for pid, (ppid, comm, tty_nr, st_ticks, args) in procs.items():',
  '    joined = " ".join(args)',
  '    if not (CAND_RE.search(joined) or CAND_RE.search(comm)): continue',
  '    if pid in tmux_pids: continue',
  '    ancs = []; cur = ppid; seen = {pid}; in_tmux = False',
  '    for _ in range(20):',
  '      if cur <= 1 or cur in seen: break',
  '      seen.add(cur)',
  '      if cur in tmux_pids: in_tmux = True; break',
  '      info = procs.get(cur)',
  '      if info:',
  '        app, ac, _, _, aa = info',
  '        if is_tmux_proc(ac, aa): in_tmux = True; break',
  '        ancs.append({"pid": cur, "comm": ac, "args": aa[:8]})',
  '        cur = app',
  '      else:',
  '        try:',
  '          rst = open(f"/proc/{cur}/stat", "r", errors="ignore").read()',
  '          lp, rp = rst.find("("), rst.rfind(")")',
  '          ac = rst[lp+1:rp] if lp >= 0 and rp > lp else ""',
  '          rest = rst[rp+2:].split() if rp > lp else []',
  '          app = int(rest[1]) if len(rest) > 1 else 0',
  '          aa = []',
  '          try: aa = [a.decode("utf-8", "ignore") for a in open(f"/proc/{cur}/cmdline", "rb").read().split(b"\\x00") if a][:8]',
  '          except Exception: pass',
  '          if is_tmux_proc(ac, aa): in_tmux = True; break',
  '          ancs.append({"pid": cur, "comm": ac, "args": aa})',
  '          cur = app',
  '        except Exception: break',
  '    if in_tmux: continue',
  '    env = {}',
  '    try:',
  '      for kv in open(f"/proc/{pid}/environ", "rb").read().split(b"\\x00"):',
  '        if b"=" not in kv: continue',
  '        k, v = kv.split(b"=", 1)',
  '        ks = k.decode("utf-8", "ignore")',
  '        if ks in ENV_KEYS: env[ks] = v.decode("utf-8", "ignore")',
  '    except Exception: pass',
  '    if env.get("TMUX"): continue',
  '    cwd = ""',
  '    try: cwd = os.readlink(f"/proc/{pid}/cwd")',
  '    except Exception: pass',
  '    tty = None; pres_cid = None',
  '    try:',
  '      for fd in os.listdir(f"/proc/{pid}/fd")[:128]:',
  '        try:',
  '          t = os.readlink(f"/proc/{pid}/fd/{fd}")',
  '          if not tty and fd in ("0","1","2"):',
  '            pm = PTS_RE.match(t)',
  '            if pm: tty = pm.group(1)',
  '          if not pres_cid:',
  '            lm = PRES_RE.search(t)',
  '            if lm: pres_cid = lm.group(1).lower()',
  '        except Exception: pass',
  '    except Exception: pass',
  '    started_ms = int((btime + st_ticks / clk) * 1000) if btime > 0 and clk > 0 else None',
  '    m_conv = CONV_RE.search(joined)',
  '    direct_cid = pres_cid or (m_conv.group(1).lower() if m_conv else None)',
  '    if direct_cid and direct_cid in claimed_cids: continue',
  '    rec = {"pid": pid, "ppid": ppid, "comm": comm, "tty": tty, "ttyNr": tty_nr, "cwd": cwd, "args": args[:24], "ancestors": ancs, "env": env, "startedAt": started_ms, "presenceConvId": pres_cid, "agy": None, "claude": None, "codex": None}',
  '    low = joined.lower()',
  '    if direct_cid and ("agy" in low or "antigravity" in low or pres_cid):',
  '      rec["agy"] = enrich_agy(direct_cid)',
  '    elif "claude" in low:',
  '      rec["claude"] = enrich_claude(cwd, started_ms, direct_cid)',
  '    elif "codex" in low:',
  '      rec["codex"] = enrich_codex(cwd, started_ms)',
  '    cands.append(rec)',
  'finally:',
  '  for c in agy_cons:',
  '    try: c.close()',
  '    except Exception: pass',
  '  if codex_con is not None:',
  '    try: codex_con.close()',
  '    except Exception: pass',
  'print(json.dumps({"candidates": cands}, ensure_ascii=False))',
].join('\n');

/**
 * Self-contained read-only Python 3 script to fetch the raw JSONL tail of a remote
 * standalone agent session for structured turn rendering in `StandaloneConversationView`.
 */
export const REMOTE_STANDALONE_TRANSCRIPT_SCRIPT = [
  'import glob, json, os, re, sqlite3, sys',
  'req = json.loads(sys.argv[1])',
  'home = os.path.expanduser("~")',
  'kind = str(req.get("agentKind") or "")',
  'src = str(req.get("transcriptSource") or "none")',
  'tp = req.get("transcriptPath") or ""',
  'cid = (req.get("conversationId") or "").strip()',
  'cwd = (req.get("cwd") or "").strip()',
  'max_b = int(req.get("maxBytes") or 786432)',
  'out = {"found": False, "source": src, "path": None, "mtimeMs": None, "truncatedHead": False, "isRunning": None, "title": None, "conversationId": cid or None, "text": ""}',
  'is_agy_kind = bool(re.match(r"^agy\\d*$", kind))',
  'if (not tp or not os.path.exists(tp)):',
  '  if is_agy_kind and cid:',
  '    bdirs = [os.path.join(home, ".gemini", "antigravity-cli")] + glob.glob(os.path.join(home, ".agy*-home", ".gemini", "antigravity-cli"))',
  '    for bd in bdirs:',
  '      for fn in ("transcript_full.jsonl","transcript.jsonl"):',
  '        cand = os.path.join(bd, "brain", cid, ".system_generated", "logs", fn)',
  '        if os.path.exists(cand): tp = cand; src = "agy"; break',
  '      if tp: break',
  '  elif kind == "claude" and cwd:',
  '    base = os.path.join(home, ".claude", "projects")',
  '    if os.path.isdir(base):',
  '      for nm in dict.fromkeys([re.sub(r"[^a-zA-Z0-9-]", "-", cwd), cwd.replace("/", "-"), re.sub(r"[/_.\\s]", "-", cwd)]):',
  '        pdir = os.path.join(base, nm)',
  '        if os.path.isdir(pdir):',
  '          fs = sorted([(os.path.getmtime(os.path.join(pdir, f)), os.path.join(pdir, f)) for f in os.listdir(pdir) if f.endswith(".jsonl")], reverse=True)',
  '          if fs: tp = fs[0][1]; src = "claude"; break',
  '  elif kind == "codex" and cwd:',
  '    ncwd = os.path.realpath(os.path.expanduser(cwd)) if os.path.exists(os.path.expanduser(cwd)) else cwd.rstrip("/")',
  '    dbs = sorted(glob.glob(os.path.join(home, ".codex", "state*.sqlite")))',
  '    if dbs:',
  '      try:',
  '        con = sqlite3.connect(f"file:{dbs[-1]}?mode=ro", uri=True, timeout=1.5)',
  '        row = con.execute("SELECT name, rollout_path FROM threads WHERE cwd=? ORDER BY updated_at DESC LIMIT 1", (ncwd,)).fetchone()',
  '        con.close()',
  '        if row and row[1] and os.path.exists(row[1]): out["title"] = row[0]; tp = row[1]; src = "codex"',
  '      except Exception: pass',
  'if tp and os.path.exists(tp):',
  '  try:',
  '    sz = os.path.getsize(tp)',
  '    mt = int(os.path.getmtime(tp) * 1000)',
  '    with open(tp, "rb") as f:',
  '      if sz > max_b: f.seek(sz - max_b); out["truncatedHead"] = True',
  '      raw = f.read().decode("utf-8", "ignore")',
  '    if out["truncatedHead"] and "\\n" in raw: raw = raw.split("\\n", 1)[1]',
  '    out["found"] = True; out["source"] = src if src != "none" else ("agy" if is_agy_kind else kind); out["path"] = tp; out["mtimeMs"] = mt; out["text"] = raw',
  '  except Exception: pass',
  'if is_agy_kind and cid:',
  '  bdirs = [os.path.join(home, ".gemini", "antigravity-cli")] + glob.glob(os.path.join(home, ".agy*-home", ".gemini", "antigravity-cli"))',
  '  for bd in bdirs:',
  '    dp = os.path.join(bd, "conversation_summaries.db")',
  '    if not os.path.exists(dp): continue',
  '    try:',
  '      con = sqlite3.connect(f"file:{dp}?mode=ro", uri=True, timeout=1.5)',
  '      row = con.execute("SELECT title, status FROM conversation_summaries WHERE conversation_id=?", (cid,)).fetchone()',
  '      con.close()',
  '      if row:',
  '        if row[0]: out["title"] = row[0]',
  '        out["isRunning"] = (row[1] == "CASCADE_RUN_STATUS_RUNNING")',
  '        break',
  '    except Exception: pass',
  'print(json.dumps(out, ensure_ascii=False))',
].join('\n');
