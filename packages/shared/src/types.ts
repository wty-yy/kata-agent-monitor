export type HostType = 'local' | 'ssh';

export type HostConnectionState = 'connected' | 'connecting' | 'disconnected' | 'error';

export type AgentKind =
  | 'agy'
  | 'agy2'
  | 'agy3'
  | 'claude'
  | 'codex'
  | 'opencode'
  | 'aider'
  | 'generic_agent'
  | 'shell';

export const AGY_VARIANT_NAME_RE = /^agy([2-9]|[1-9]\d+)?$/;

export function isAgyAgentKind(kind: AgentKind | string | null | undefined): boolean {
  if (typeof kind !== 'string') return false;
  return /^agy\d*$/.test(kind);
}

export function isValidAgyVariantName(name: string | null | undefined): boolean {
  if (typeof name !== 'string') return false;
  return AGY_VARIANT_NAME_RE.test(name);
}

export interface AgyVariantInfo {
  name: string;
  binaryPath: string;
  label: string | null;
  sharesConversations: boolean;
}

export interface HostAgyVariantsResponse {
  hostId: string;
  variants: AgyVariantInfo[];
  scannedAt: number;
}

export type PaneActivityStatus =
  | 'needs_attention'
  | 'completed'
  | 'running'
  | 'monitoring'
  | 'idle'
  | 'error';

export type AttentionBucket =
  | 'needs_attention'
  | 'unread_completed'
  | 'pinned'
  | 'running'
  | 'monitoring';

export type GoalStepStatus = 'pending' | 'in_progress' | 'done' | 'skipped' | 'failed';

export interface GoalStepItem {
  title: string;
  status: GoalStepStatus;
}

export type GoalWorkMode = 'goal' | 'schedule' | 'swarm' | 'background';

export interface GoalProgress {
  mode: GoalWorkMode;
  active: boolean;
  goalTitle?: string | null;
  phaseLabel: string;
  steps: GoalStepItem[];
  doneSteps: number;
  totalSteps: number;
  percent: number | null;
  currentStep: string | null;
  scheduleInfo?: {
    kind: 'timer' | 'cron';
    intervalText: string;
    prompt?: string | null;
    nextWakeAt?: number | null;
  } | null;
  swarmInfo?: {
    title: string;
    activeWorkers: number;
    totalWorkers: number;
    postCount: number;
  } | null;
  updatedAt: number;
}

export type EnrichmentSource = 'native' | 'tmux' | 'hybrid';

export type PaneSourceKind = 'tmux' | 'feishu' | 'kitty' | 'standalone' | 'antigravity_app';

export type PaneArchiveReason = 'manual' | 'stale';

export type StandaloneTranscriptSource = 'agy' | 'claude' | 'codex' | 'none';

export interface AntigravityAppPaneMeta {
  conversationId: string;
  projectId: string | null;
  projectName: string | null;
  workspacePath: string;
  isAppRunning: boolean;
  isOpenInApp: boolean;
  isArchivedInApp: boolean;
  model: string | null;
  subagentCount: number;
  lastUserViewAt: number | null;
  canSendInput: false;
}

export interface KittyPaneMeta {
  socketPath: string;
  kittyPid: number;
  osWindowId: number;
  tabId: number;
  tabTitle: string;
  windowId: number;
  isFocused: boolean;
}

export interface StandalonePaneMeta {
  pid: number;
  ppid: number;
  tty: string | null;
  terminalApp: string;
  terminalLabel: string;
  cmdline: string;
  startedAt: number | null;
  transcriptSource: StandaloneTranscriptSource;
  canSendInput: boolean;
}

export interface FeishuPendingApproval {
  approvalId: string;
  actionType: string;
  docLabel: string;
  summary: string;
  createdAt: number;
  expiresAt: number;
  documentId?: string;
  previewBefore?: string;
  previewAfter?: string;
}

export interface FeishuGoalItem {
  goalId: string;
  taskKind: string;
  status: 'active' | 'paused' | 'running' | 'pending' | string;
  goalPrompt: string;
  iterationCount: number;
  maxIterations: number;
  intervalSeconds: number;
  lastRunAt: number | null;
  nextRunAt: number | null;
  lastSummary: string;
  lastNote?: string;
  phaseHistoryCount?: number;
}

export interface FeishuQueuedMessageItem {
  id: string;
  text: string;
  queuedAt: number;
  source: 'web' | 'feishu';
  removable: boolean;
}

export interface FeishuWorkspaceOption {
  name: string;
  path: string;
  description?: string;
}

export interface FeishuSessionMeta {
  chatId: string;
  threadId: string | null;
  workspaceName: string;
  workspacePath: string;
  docAlias: string;
  modelOverride: string | null;
  accountOverride: string | null;
  autoApproveMode: string | null;
  isFeishuActiveTurn: boolean;
  isWebRunningTurn: boolean;
  pendingApprovals: FeishuPendingApproval[];
  activeGoals: FeishuGoalItem[];
  availableWorkspaces: FeishuWorkspaceOption[];
  availableAccounts: string[];
  queuedMessages: FeishuQueuedMessageItem[];
  queueMergeEnabled: boolean;
  canCancelTurn: boolean;
  canSteerQueue: boolean;
}

export interface ConversationToolStep {
  id: string;
  name: string;
  summary: string;
  argsPreview?: string | null;
  outputPreview?: string | null;
  status: 'running' | 'done' | 'error';
  exitCode?: number | null;
  createdAt: number | null;
}

export interface ConversationTurnItem {
  turnIndex: number;
  stepIndex: number;
  userPrompt: string;
  createdAt: number | null;
  completedAt: number | null;
  model: string | null;
  thinkingBlocks: string[];
  toolSteps: ConversationToolStep[];
  assistantReply: string | null;
  isRunning: boolean;
}

export interface ConversationTranscriptResponse {
  paneKey: string;
  conversationId: string | null;
  title: string | null;
  totalTurns: number;
  turns: ConversationTurnItem[];
  updatedAt: number;
  feishuMeta: FeishuSessionMeta | null;
}

export interface StandaloneTranscriptResponse {
  paneKey: string;
  conversationId: string | null;
  sessionTitle: string | null;
  model: string | null;
  cwd: string;
  agentType: AgentKind;
  updatedAt: number;
  turns: ConversationTurnItem[];
  totalTurns: number;
  truncated: boolean;
  terminalApp: string;
  terminalLabel: string;
  pid: number;
  tty: string | null;
  transcriptSource: StandaloneTranscriptSource;
  standaloneMeta: StandalonePaneMeta | null;
}

export interface AntigravityAppTranscriptResponse {
  paneKey: string;
  conversationId: string;
  sessionTitle: string | null;
  title: string | null;
  model: string | null;
  cwd: string;
  agentType: AgentKind;
  updatedAt: number;
  turns: ConversationTurnItem[];
  totalTurns: number;
  truncated: boolean;
  transcriptSource: 'agy' | 'none';
  canSendInput: false;
  terminalApp: 'antigravity-app';
  terminalLabel: 'Antigravity App';
  pid: number;
  tty: null;
  standaloneMeta: null;
  antigravityAppMeta: AntigravityAppPaneMeta | null;
}

export interface HostStats {
  totalPanes: number;
  agentPanes: number;
  needsAttention: number;
  unreadCompleted: number;
  running: number;
  monitoring?: number;
  archivedPanes?: number;
}

export interface HostInfo {
  id: string;
  name: string;
  type: HostType;
  sshHost?: string;
  sshPort?: number;
  sshUser?: string;
  enabled: boolean;
  isLocal: boolean;
  order: number;
  connectionState: HostConnectionState;
  lastSeenAt: number | null;
  latencyMs: number | null;
  errorMessage: string | null;
  stats: HostStats;
}

export interface LatestReplySummary {
  format: 'markdown' | 'terminal';
  preview: string;
  fullText: string;
  /** True when `fullText` was stripped from a compact wire snapshot and can be fetched lazily via `/api/panes/:paneKey/reply`. */
  hasFullText?: boolean;
  capturedAt: number;
  promptHint?: string | null;
}

export interface PaneInfo {
  /** Composite globally unique key: `${hostId}::${paneId}` */
  key: string;
  hostId: string;
  hostName: string;
  sessionId: string;
  sessionName: string;
  windowId: string;
  windowIndex: number;
  windowName: string;
  paneId: string;
  paneIndex: number;
  /** Human-readable tmux target e.g. `go2:1.1` */
  target: string;
  width: number;
  height: number;
  windowPaneCount?: number;
  windowZoomed?: boolean;
  active: boolean;
  dead: boolean;
  currentCommand: string;
  paneTitle: string;
  currentPath: string;
  pid: number;
  isAgent: boolean;
  agentKind: AgentKind;
  /** Exact Antigravity CLI account/profile variant when running `agy`/`agy2`/`agy3`/... (e.g. `'agy'`, `'agy2'`, `'agy3'`). */
  agyVariant?: string | null;
  conversationId: string | null;
  conversationTitle: string | null;
  customAlias: string | null;
  status: PaneActivityStatus;
  statusReason: string | null;
  unread: boolean;
  /** True when the user asked a follow-up question inside an active monitoring/Goal/Swarm pane and received a completed reply that has not yet been read. */
  monitoringReplyUnread?: boolean;
  pinned: boolean;
  lastCompletedAt: number | null;
  lastActivityAt: number;
  lastReadAt: number | null;
  /** Timestamp (ms) of the user's most recent prompt in this conversation (stable across spinner/tool ticks). */
  lastPromptAt?: number | null;
  latestReply: LatestReplySummary | null;
  latestPrompt?: string | null;
  hasReplyForLatestPrompt?: boolean;
  currentProgress?: string | null;
  goalProgress?: GoalProgress | null;
  enrichmentSource: EnrichmentSource;
  /** Distinguishes standard tmux panes from headless `feishu-agent`, native `kitty`, and `standalone` sessions. Defaults to `'tmux'`. */
  sourceKind?: PaneSourceKind;
  /** Named local tmux socket (`tmux -L <socket>`) when discovered outside the default server (e.g. `trainmon_site_ai`). */
  tmuxSocket?: string;
  /** Rich metadata for `feishu-agent` sessions (`sourceKind === 'feishu'`). */
  feishuMeta?: FeishuSessionMeta | null;
  /** Rich metadata for native Kitty remote-control windows (`sourceKind === 'kitty'`). */
  kittyMeta?: KittyPaneMeta | null;
  /** Rich metadata for standalone non-tmux terminal agents (`sourceKind === 'standalone'`). */
  standaloneMeta?: StandalonePaneMeta | null;
  /** Rich metadata for Antigravity desktop App conversations (`sourceKind === 'antigravity_app'`). */
  antigravityAppMeta?: AntigravityAppPaneMeta | null;
  /** True when this persistent conversation is archived in Agent Monitor (non-destructive, excluded from active lists & counters). */
  archived?: boolean;
  /** Reason this conversation is archived (`'manual'` or `'stale'`). */
  archiveReason?: PaneArchiveReason | null;
  /** Stable timestamp (ms) associated with archiving. */
  archivedAt?: number | null;
}

export interface TmuxWindowTree {
  windowId: string;
  windowIndex: number;
  windowName: string;
  active: boolean;
  panes: PaneInfo[];
  unreadCount: number;
  attentionCount: number;
  runningCount: number;
  monitoringCount?: number;
  agentPaneCount: number;
  archivedCount?: number;
}

export interface TmuxSessionTree {
  sessionId: string;
  sessionName: string;
  attached: boolean;
  /** Named local tmux socket (`tmux -L <socket>`) when this session belongs to an extra local tmux server. */
  tmuxSocket?: string;
  windows: TmuxWindowTree[];
  unreadCount: number;
  attentionCount: number;
  runningCount: number;
  monitoringCount?: number;
  agentPaneCount: number;
  totalPaneCount: number;
  archivedCount?: number;
}

export interface HostTree {
  host: HostInfo;
  sessions: TmuxSessionTree[];
}

export interface AttentionItem {
  paneKey: string;
  bucket: AttentionBucket;
  priorityScore: number;
  pane: PaneInfo;
}

export interface MonitorSnapshot {
  hosts: HostInfo[];
  trees: HostTree[];
  attentionQueue: AttentionItem[];
  updatedAt: number;
}

export interface SshConfigHost {
  alias: string;
  hostname?: string;
  user?: string;
  port?: number;
  alreadyAdded: boolean;
}

export interface AppSettings {
  webhookUrl: string;
  webhookEnabled: boolean;
  webhookEvents: Array<'needs_attention' | 'completed'>;
  pollIntervalMs: number;
  silenceThresholdMs: number;
  soundEnabled: boolean;
  browserNotificationsEnabled: boolean;
  autoMarkReadDelayMs: number;
  /** Days before idle unpinned persistent conversations auto-archive (0 = never, default 7, max 365). */
  conversationRetentionDays: number;
}

export interface PaneCaptureResponse {
  paneKey: string;
  ansi: string;
  plain: string;
  width: number;
  height: number;
  capturedAt: number;
}

export type NewTmuxTargetMode = 'window' | 'pane';

export type PathSuggestionMatchKind = 'child' | 'prefix' | 'segment';

export interface PathSuggestionItem {
  /** Absolute directory path on the target host, e.g. `/home/yy/Coding/GitHub` */
  path: string;
  /** Display path with leading `~` when inside `homeDir`, e.g. `~/Coding/GitHub` */
  displayPath: string;
  /** Directory basename, e.g. `GitHub` (or `~` for `homeDir`, `/` for root) */
  name: string;
  matchKind: PathSuggestionMatchKind;
}

export interface HostPathsResponse {
  homeDir: string;
  baseDir: string;
  query: string;
  items: PathSuggestionItem[];
}

export const KITTY_SESSION_ID = '$kitty';
export const KITTY_SESSION_NAME = 'kitty';

export const STANDALONE_SESSION_ID = '$standalone';
export const STANDALONE_SESSION_NAME = 'standalone';

export const ANTIGRAVITY_APP_SESSION_ID = '$antigravity-app';
export const ANTIGRAVITY_APP_SESSION_NAME = 'antigravity-app';

export const VIRTUAL_SESSION_IDS: ReadonlySet<string> = new Set([
  '$feishu-agent',
  KITTY_SESSION_ID,
  STANDALONE_SESSION_ID,
  ANTIGRAVITY_APP_SESSION_ID,
]);

export const VIRTUAL_SESSION_NAMES: ReadonlySet<string> = new Set([
  'feishu-agent',
  KITTY_SESSION_NAME,
  STANDALONE_SESSION_NAME,
  ANTIGRAVITY_APP_SESSION_NAME,
]);

export const PERSISTENT_SOURCE_KINDS: ReadonlySet<PaneSourceKind> = new Set<PaneSourceKind>([
  'feishu',
  'antigravity_app',
]);

export function isPersistentConversationSource(
  sourceKind: PaneSourceKind | null | undefined
): boolean {
  return sourceKind != null && PERSISTENT_SOURCE_KINDS.has(sourceKind);
}

export const DEFAULT_CONVERSATION_RETENTION_DAYS = 7;
export const MAX_CONVERSATION_RETENTION_DAYS = 365;
export const ARCHIVE_WAKE_GRACE_MS = 1000;
const DAY_MS = 86_400_000;

export function clampConversationRetentionDays(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_CONVERSATION_RETENTION_DAYS;
  }
  return Math.max(0, Math.min(MAX_CONVERSATION_RETENTION_DAYS, Math.round(value)));
}

export interface EvaluateConversationArchiveInput {
  sourceKind?: PaneSourceKind | null;
  status: PaneActivityStatus;
  goalProgress?: Pick<GoalProgress, 'active'> | null;
  pinned: boolean;
  lastCompletedAt?: number | null;
  lastPromptAt?: number | null;
  lastActivityAt?: number | null;
  latestReplyCapturedAt?: number | null;
  persistedArchivedAt?: number | null;
  persistedUnarchivedAt?: number | null;
  isOpenInApp?: boolean;
  isArchivedInApp?: boolean;
  retentionDays: number;
  now: number;
}

export interface EvaluateConversationArchiveResult {
  archived: boolean;
  archiveReason: PaneArchiveReason | null;
  archivedAt: number | null;
  /** True when a previously manually-archived pane woke up due to live activity, pinning, or newer real activity and `archived_at` should be cleared in DB. */
  shouldClearPersistedArchive: boolean;
}

function normalizeArchiveTs(ts: number | null | undefined): number {
  return typeof ts === 'number' && Number.isFinite(ts) && ts > 0 ? ts : 0;
}

/**
 * Pure unified lifecycle evaluator for persistent conversation sources (`feishu`, `antigravity_app`, etc.).
 *
 * Precedence:
 * 1. Live (`running` | `needs_attention` | `monitoring` | active `goalProgress`) or `pinned` -> always Active (clears any persisted manual archive).
 * 2. Manual archive (`persistedArchivedAt`): auto-wakes if `realActivityTs > persistedArchivedAt + 1000`; otherwise archived with `'manual'`.
 * 3. Non-persistent sources (`tmux`, `kitty`, `standalone`) never auto-archive.
 * 4. `isOpenInApp` -> exempt from auto-archive & native App archive default.
 * 5. `isArchivedInApp` -> archived by default unless manually restored (`persistedUnarchivedAt`).
 * 6. Staleness cutoff (`retentionDays > 0`): if `max(realActivityTs, persistedUnarchivedAt) < now - retentionDays * 86_400_000` -> archived with `'stale'`.
 */
export function evaluateConversationArchive(
  input: EvaluateConversationArchiveInput
): EvaluateConversationArchiveResult {
  const isLive =
    input.status === 'running' ||
    input.status === 'needs_attention' ||
    input.status === 'monitoring' ||
    Boolean(input.goalProgress?.active);

  const realActivityTs = Math.max(
    normalizeArchiveTs(input.lastCompletedAt),
    normalizeArchiveTs(input.latestReplyCapturedAt),
    normalizeArchiveTs(input.lastActivityAt),
    normalizeArchiveTs(input.lastPromptAt)
  );
  const persistedArchivedAt = normalizeArchiveTs(input.persistedArchivedAt) || null;
  const persistedUnarchivedAt = normalizeArchiveTs(input.persistedUnarchivedAt) || null;

  if (isLive || input.pinned) {
    return {
      archived: false,
      archiveReason: null,
      archivedAt: null,
      shouldClearPersistedArchive: persistedArchivedAt !== null,
    };
  }

  let shouldClearPersistedArchive = false;
  if (persistedArchivedAt !== null) {
    if (realActivityTs > persistedArchivedAt + ARCHIVE_WAKE_GRACE_MS) {
      shouldClearPersistedArchive = true;
    } else {
      return {
        archived: true,
        archiveReason: 'manual',
        archivedAt: persistedArchivedAt,
        shouldClearPersistedArchive: false,
      };
    }
  }

  if (!isPersistentConversationSource(input.sourceKind)) {
    return {
      archived: false,
      archiveReason: null,
      archivedAt: null,
      shouldClearPersistedArchive,
    };
  }

  if (input.isOpenInApp) {
    return {
      archived: false,
      archiveReason: null,
      archivedAt: null,
      shouldClearPersistedArchive,
    };
  }

  if (input.isArchivedInApp === true && persistedUnarchivedAt === null) {
    return {
      archived: true,
      archiveReason: 'manual',
      archivedAt: realActivityTs || null,
      shouldClearPersistedArchive,
    };
  }

  const retentionDays = clampConversationRetentionDays(input.retentionDays);
  if (retentionDays > 0) {
    const recencyTs = Math.max(realActivityTs, persistedUnarchivedAt ?? 0);
    const retentionMs = retentionDays * DAY_MS;
    if (recencyTs > 0 && recencyTs < input.now - retentionMs) {
      return {
        archived: true,
        archiveReason: 'stale',
        archivedAt: recencyTs + retentionMs,
        shouldClearPersistedArchive,
      };
    }
  }

  return {
    archived: false,
    archiveReason: null,
    archivedAt: null,
    shouldClearPersistedArchive,
  };
}

export function isVirtualSessionId(sessionId: string): boolean {
  return VIRTUAL_SESSION_IDS.has(sessionId);
}

export function isVirtualSessionName(sessionName: string): boolean {
  return VIRTUAL_SESSION_NAMES.has(sessionName);
}

export function makeKittyPaneId(kittyPid: number, windowId: number): string {
  return `kitty:${kittyPid}:${windowId}`;
}

export function isKittyPaneId(paneId: string): boolean {
  return /^kitty:\d+:\d+$/.test(paneId);
}

export function parseKittyPaneId(paneId: string): { kittyPid: number; windowId: number } | null {
  const m = paneId.match(/^kitty:(\d+):(\d+)$/);
  if (!m) return null;
  const kittyPid = Number.parseInt(m[1], 10);
  const windowId = Number.parseInt(m[2], 10);
  if (!Number.isFinite(kittyPid) || !Number.isFinite(windowId)) return null;
  return { kittyPid, windowId };
}

export function makeStandalonePaneId(pid: number): string {
  return `standalone:${pid}`;
}

export function isStandalonePaneId(paneId: string): boolean {
  return /^standalone:\d+$/.test(paneId);
}

export function parseStandalonePaneId(paneId: string): { pid: number } | null {
  const m = paneId.match(/^standalone:(\d+)$/);
  if (!m) return null;
  const pid = Number.parseInt(m[1], 10);
  if (!Number.isFinite(pid) || pid <= 0) return null;
  return { pid };
}

export function makeAntigravityAppPaneId(conversationId: string): string {
  return `agyapp:${conversationId}`;
}

export function isAntigravityAppPaneId(paneId: string): boolean {
  return parseAntigravityAppPaneId(paneId) !== null;
}

export function parseAntigravityAppPaneId(paneId: string): { conversationId: string } | null {
  const m = paneId.match(/^agyapp:([A-Za-z0-9._-]+)$/);
  if (!m) return null;
  const conversationId = m[1];
  if (conversationId === '.' || conversationId === '..') return null;
  return { conversationId };
}

export const TMUX_SOCKET_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;

export function isValidTmuxSocketName(socketName: string): boolean {
  return (
    TMUX_SOCKET_NAME_RE.test(socketName) &&
    socketName !== '.' &&
    socketName !== '..' &&
    socketName !== 'default'
  );
}

export function makeScopedTmuxPaneId(socketName: string, rawPaneId: string): string {
  return `sock:${socketName}:${rawPaneId}`;
}

export function makeScopedTmuxWindowId(socketName: string, rawWindowId: string): string {
  return `sock:${socketName}:${rawWindowId}`;
}

export function makeScopedTmuxSessionId(socketName: string, rawSessionId: string): string {
  return `sock:${socketName}:${rawSessionId}`;
}

export function parseScopedTmuxPaneId(
  paneId: string
): { socketName: string; rawPaneId: string } | null {
  const m = paneId.match(/^sock:([A-Za-z0-9._-]{1,64}):(%\d+)$/);
  if (!m) return null;
  const socketName = m[1];
  if (!isValidTmuxSocketName(socketName)) return null;
  return { socketName, rawPaneId: m[2] };
}

export function parseScopedTmuxWindowId(
  windowId: string
): { socketName: string; rawWindowId: string } | null {
  const m = windowId.match(/^sock:([A-Za-z0-9._-]{1,64}):(@\d+)$/);
  if (!m) return null;
  const socketName = m[1];
  if (!isValidTmuxSocketName(socketName)) return null;
  return { socketName, rawWindowId: m[2] };
}

export function parseScopedTmuxSessionId(
  sessionId: string
): { socketName: string; rawSessionId: string } | null {
  const m = sessionId.match(/^sock:([A-Za-z0-9._-]{1,64}):(\$\d+)$/);
  if (!m) return null;
  const socketName = m[1];
  if (!isValidTmuxSocketName(socketName)) return null;
  return { socketName, rawSessionId: m[2] };
}

export function isTmuxPaneIdOrScoped(paneId: string): boolean {
  return /^%\d+$/.test(paneId) || parseScopedTmuxPaneId(paneId) !== null;
}

export function makePaneKey(hostId: string, paneId: string): string {
  return `${hostId}::${paneId}`;
}

export function parsePaneKey(paneKey: string): { hostId: string; paneId: string } | null {
  const idx = paneKey.indexOf('::');
  if (idx <= 0 || idx >= paneKey.length - 2) return null;
  return {
    hostId: paneKey.slice(0, idx),
    paneId: paneKey.slice(idx + 2),
  };
}
