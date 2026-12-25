import type {
  AgyVariantInfo,
  HostConnectionState,
  HostPathsResponse,
} from '@agent-monitor/shared';
import type { AgySwitchTransport } from './agy-switch.js';

export interface RawTmuxPane {
  sessionId: string;
  sessionName: string;
  sessionAttached: boolean;
  windowId: string;
  windowIndex: number;
  windowName: string;
  windowActive: boolean;
  paneId: string;
  paneIndex: number;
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
  /** Present when this pane was discovered from an extra local named tmux socket (`tmux -L <socket>`). */
  tmuxSocket?: string;
}

export interface CaptureResult {
  ansi: string;
  plain: string;
}

export interface PaneFrameResult {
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
}

export interface NewWindowOptions {
  windowName?: string;
  cwd?: string;
  command?: string;
}

export interface NewPaneTarget {
  sessionName: string;
  windowId?: string;
  windowIndex?: number;
}

export interface NewPaneOptions {
  cwd?: string;
  command?: string;
}

export interface CreatedTmuxPane {
  paneId: string;
  sessionName: string;
  windowId: string;
  windowIndex: number;
}

export interface MovePaneTarget {
  sessionName: string;
  windowId?: string;
  /** Optional expected tmux socket name (`undefined` for default/primary socket) to reject cross-socket moves. */
  tmuxSocket?: string;
}

export interface MovedTmuxPane {
  paneId: string;
  sessionName: string;
  windowId: string;
  windowIndex: number;
}

export interface HostDriverStatus {
  connectionState: HostConnectionState;
  latencyMs: number | null;
  lastSeenAt: number | null;
  errorMessage: string | null;
}

export interface PaneZoomResult {
  changed: boolean;
  zoomed: boolean;
}

export type TmuxWindowSizeMode = 'latest' | 'largest' | 'smallest' | 'manual' | 'unset';

export interface WindowResizeResult {
  width: number;
  height: number;
  prevWidth: number;
  prevHeight: number;
  prevWindowSize: string;
}

export interface PasteImageResult {
  mode: 'clipboard' | 'path';
  path: string;
}

export interface HostDriver {
  readonly hostId: string;
  readonly isLocal: boolean;
  getStatus(): HostDriverStatus;
  listPanes(): Promise<RawTmuxPane[]>;
  capturePane(paneId: string, lines?: number): Promise<CaptureResult>;
  capturePaneFrame?(paneId: string, historyLines?: number): Promise<PaneFrameResult>;
  sendText(paneId: string, text: string, submit?: boolean): Promise<void>;
  sendRawInput?(paneId: string, data: string): Promise<void>;
  sendRawInputAndCapture?(
    paneId: string,
    data: string,
    historyLines?: number
  ): Promise<PaneFrameResult>;
  pasteText?(paneId: string, text: string): Promise<void>;
  pasteTextAndCapture?(
    paneId: string,
    text: string,
    historyLines?: number
  ): Promise<PaneFrameResult>;
  pasteImage?(paneId: string, imageBytes: Buffer, mimeType: string): Promise<PasteImageResult>;
  sendKey(paneId: string, tmuxKey: string): Promise<void>;
  newWindow(sessionName: string, opts?: NewWindowOptions): Promise<void>;
  createWindow?(sessionName: string, opts?: NewWindowOptions): Promise<CreatedTmuxPane>;
  createPaneInWindow?(target: NewPaneTarget, opts?: NewPaneOptions): Promise<CreatedTmuxPane>;
  movePane?(sourcePaneId: string, target: MovePaneTarget): Promise<MovedTmuxPane>;
  listPaths?(query: string, limit?: number): Promise<HostPathsResponse>;
  listAgyVariants?(): Promise<AgyVariantInfo[]>;
  createAgySwitchTransport?(paneId: string): AgySwitchTransport;
  openOrCreateWindow?(
    sessionName: string,
    opts?: NewWindowOptions
  ): Promise<{ paneId: string; sessionName: string }>;
  renameSession?(oldName: string, newName: string): Promise<void>;
  toggleZoomPane?(paneId: string): Promise<void>;
  setPaneZoom?(paneId: string, zoomed: boolean): Promise<PaneZoomResult>;
  resizeWindow?(
    paneId: string,
    cols: number,
    rows: number,
    restoreWindowSize?: TmuxWindowSizeMode
  ): Promise<WindowResizeResult>;
  killPane(paneId: string): Promise<void>;
  killSession?(sessionName: string): Promise<void>;
  reconnect(): Promise<void>;
  dispose(): Promise<void>;
}
