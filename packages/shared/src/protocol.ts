import type {
  AgyVariantInfo,
  AntigravityAppPaneMeta,
  AntigravityAppTranscriptResponse,
  AppSettings,
  ConversationTranscriptResponse,
  FeishuGoalItem,
  FeishuPendingApproval,
  FeishuQueuedMessageItem,
  FeishuSessionMeta,
  HostAgyVariantsResponse,
  HostInfo,
  HostPathsResponse,
  KittyPaneMeta,
  LatestReplySummary,
  MonitorSnapshot,
  NewTmuxTargetMode,
  PaneArchiveReason,
  PaneCaptureResponse,
  PaneInfo,
  PaneSourceKind,
  PathSuggestionItem,
  PathSuggestionMatchKind,
  SshConfigHost,
  StandalonePaneMeta,
  StandaloneTranscriptResponse,
  StandaloneTranscriptSource,
} from './types.js';
import type { NormalizedSnapshot, SnapshotDelta } from './snapshot-delta.js';
import type { PaneTermDelta } from './pane-term-delta.js';

// ---- REST API Payloads ----

export interface AuthStatusResponse {
  authenticated: boolean;
  authRequired: boolean;
  setupRequired: boolean;
}

export interface LoginRequest {
  password: string;
}

export interface CreateHostRequest {
  name: string;
  sshHost: string;
  sshPort?: number;
  sshUser?: string;
}

export interface UpdateHostRequest {
  name?: string;
  sshHost?: string;
  sshPort?: number;
  sshUser?: string;
  enabled?: boolean;
  order?: number;
}

export interface SshConfigResponse {
  candidates: SshConfigHost[];
}

export interface SendMessageRequest {
  text: string;
  submit?: boolean;
}

export interface SendKeyRequest {
  key: string;
}

export interface SetReadRequest {
  unread: boolean;
}

export interface SetPinRequest {
  pinned: boolean;
}

export interface SetArchiveRequest {
  archived: boolean;
}

export interface ArchiveStaleRequest {
  olderThanDays: number;
  sourceKind?: PaneSourceKind;
  hostId?: string;
}

export interface ArchiveStaleResponse {
  ok: true;
  archivedCount: number;
  archivedKeys: string[];
}

export interface UpdatePaneMetaRequest {
  customAlias: string | null;
}

export interface MarkAllReadRequest {
  hostId?: string;
}

export interface NewWindowRequest {
  hostId: string;
  sessionName: string;
  /** 'window' (default) creates a new tmux window (or new session if missing); 'pane' splits inside an existing window using left-to-right bottom-left -> bottom-right layout. */
  mode?: NewTmuxTargetMode;
  /** Target tmux window ID (e.g. '@12') when mode === 'pane'. */
  windowId?: string;
  /** Optional fallback window index when mode === 'pane' and windowId is omitted. */
  windowIndex?: number;
  windowName?: string;
  cwd?: string;
  command?: string;
}

export interface NewWindowResponse {
  ok: true;
  mode: NewTmuxTargetMode;
  paneId: string;
  paneKey: string;
  sessionName: string;
  windowId: string;
  windowIndex: number;
}

export interface RenameSessionRequest {
  hostId: string;
  sessionName: string;
  newSessionName: string;
}

export interface MovePaneRequest {
  sourcePaneKey: string;
  targetHostId: string;
  targetSessionName: string;
  /** Target tmux windowId (e.g. '@12'). When provided, joins the pane into that window; when omitted, moves the pane into a new window inside `targetSessionName`. */
  targetWindowId?: string;
}

export interface MovePaneResponse {
  ok: true;
  paneKey: string;
  sessionName: string;
  windowId: string;
  windowIndex: number;
}

export interface UpdateFeishuSessionRequest {
  workspaceName?: string;
  modelOverride?: string | null;
  accountOverride?: string | null;
  autoApproveMode?: string | null;
  docAlias?: string;
  resetConversation?: boolean;
}

export interface OpenFeishuInTmuxRequest {
  sessionName?: string;
  windowName?: string;
}

export interface OpenFeishuInTmuxResponse {
  ok: boolean;
  sessionName: string;
  paneId: string;
  paneKey: string;
  alreadyOpen?: boolean;
}

export interface SendFeishuMessageRequest {
  text: string;
  mode?: 'queue' | 'steer';
}

export interface SendFeishuMessageResponse {
  ok: boolean;
  delivery: 'headless' | 'tmux' | 'feishu_bridge';
  paneKey: string;
  queued?: boolean;
  queueLength?: number;
  steered?: boolean;
  itemId?: string | null;
}

export type FeishuCardActionRequest =
  | { kind: 'approval'; action: 'approve' | 'cancel'; approvalId: string }
  | { kind: 'approval_batch'; action: 'approve_batch' | 'cancel_batch'; approvalIds: string[] }
  | {
      kind: 'goal';
      action: 'goal_now' | 'goal_pause' | 'goal_resume' | 'goal_stop';
      goalId: string;
    }
  | { kind: 'queue'; action: 'queue_steer' | 'queue_clear' | 'queue_remove'; itemId?: string };

export interface FeishuCardActionResponse {
  ok: boolean;
  toastType: 'success' | 'info' | 'warning' | 'error';
  message: string;
  updatedStatus?: string;
}

export interface KillPaneRequest {
  confirm: true;
}

export type SwitchAgyErrorCode = 'PANE_BUSY' | 'NO_CONVERSATION_ID' | 'SWITCH_IN_PROGRESS';

export interface SwitchAgyRequest {
  target: string;
  force?: boolean;
  allowNewSession?: boolean;
}

export interface SwitchAgyResponse {
  ok: true;
  paneKey: string;
  fromVariant: string;
  toVariant: string;
  conversationId: string | null;
  respawned: boolean;
  pane?: PaneInfo | null;
}

export type UpdateSettingsRequest = Partial<AppSettings>;

export interface TestWebhookResponse {
  ok: boolean;
  statusCode?: number;
  error?: string;
}

export interface PaneReplyResponse {
  paneKey: string;
  latestReply: LatestReplySummary | null;
}

// ---- WebSocket Messages (/ws/events) ----

export type PaneEventType = 'completed' | 'needs_attention' | 'running' | 'removed';

export type ServerEventMessage =
  | { type: 'snapshot'; data: MonitorSnapshot }
  | { type: 'snapshot_init'; epoch: string; seq: number; state: NormalizedSnapshot }
  | { type: 'snapshot_delta'; epoch: string; delta: SnapshotDelta }
  | { type: 'sync_ok'; epoch: string; seq: number }
  | { type: 'pane_event'; event: PaneEventType; pane: PaneInfo; timestamp: number }
  | {
      type: 'pane_capture';
      paneKey: string;
      ansi: string;
      plain: string;
      width: number;
      height: number;
      capturedAt: number;
    }
  | { type: 'host_status'; host: HostInfo }
  | { type: 'pong'; timestamp: number };

export type ClientEventMessage =
  | { type: 'subscribe_pane'; paneKey: string | null; lines?: number }
  | { type: 'focus_pane'; paneKey: string | null }
  | { type: 'visibility'; hidden: boolean; epoch?: string; sinceSeq?: number }
  | { type: 'resync'; epoch?: string; sinceSeq?: number }
  | { type: 'request_snapshot' }
  | { type: 'ping' };

// ---- WebSocket Messages (/ws/pty) ----

export type ServerPtyMessage =
  | { type: 'ready'; paneKey: string; cols: number; rows: number }
  | { type: 'output'; data: string }
  | { type: 'exit'; code: number | null; signal?: number }
  | { type: 'error'; message: string }
  | { type: 'pong'; ts?: number };

export type ClientPtyMessage =
  | { type: 'input'; data: string }
  | { type: 'resize'; cols: number; rows: number }
  | { type: 'ping' };

// ---- WebSocket Messages (/ws/pane-term — Single-Pane Interactive xterm.js) ----

export interface PaneTerminalFrame {
  paneKey: string;
  width: number;
  height: number;
  cursorX: number;
  cursorY: number;
  cursorVisible: boolean;
  alternateOn: boolean;
  mouseEnabled?: boolean;
  mouseSgr?: boolean;
  historyAnsi: string;
  screenAnsi: string;
  capturedAt: number;
}

export type ServerPaneTermMessage =
  | { type: 'frame'; frame: PaneTerminalFrame; historyChanged: boolean; seq?: number }
  | { type: 'frame_delta'; delta: PaneTermDelta }
  | { type: 'error'; message: string }
  | { type: 'closed'; reason: string }
  | { type: 'pong'; ts?: number };

export type ClientPaneTermMessage =
  | { type: 'input'; data: string; fastScroll?: boolean }
  | { type: 'paste'; data: string }
  | { type: 'refresh' }
  | { type: 'pause' }
  | { type: 'resume' }
  | { type: 'ping' };

export type {
  AgyVariantInfo,
  AntigravityAppPaneMeta,
  AntigravityAppTranscriptResponse,
  ConversationTranscriptResponse,
  FeishuGoalItem,
  FeishuPendingApproval,
  FeishuQueuedMessageItem,
  FeishuSessionMeta,
  HostAgyVariantsResponse,
  HostPathsResponse,
  KittyPaneMeta,
  NewTmuxTargetMode,
  PaneArchiveReason,
  PaneCaptureResponse,
  PaneSourceKind,
  PathSuggestionItem,
  PathSuggestionMatchKind,
  StandalonePaneMeta,
  StandaloneTranscriptResponse,
  StandaloneTranscriptSource,
};
