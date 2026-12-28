import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  ALLOWED_TMUX_KEYS,
  normalizePasteForTmux,
  parseStandalonePaneId,
  shouldUseAtomicPaste,
} from '@agent-monitor/shared';
import type {
  AgyVariantInfo,
  GoalProgress,
  GoalStepItem,
  GoalStepStatus,
  GoalWorkMode,
  HostPathsResponse,
  LatestReplySummary,
  PaneInfo,
  StandaloneTranscriptResponse,
} from '@agent-monitor/shared';
import { normalizeAgyVariantName } from '../enrichment/agent-detector.js';
import { estimateCronMaxIntervalMs, parseAgyTimestamp } from '../enrichment/agy-enricher.js';
import {
  createRemoteAgySwitchTransport,
  discoverRemoteAgyVariants,
  type AgySwitchTransport,
} from './agy-switch.js';
import {
  buildRemoteStandaloneTranscriptResponse,
  parseRemoteStandaloneScanOutput,
  REMOTE_STANDALONE_SCAN_SCRIPT,
  REMOTE_STANDALONE_TRANSCRIPT_SCRIPT,
  type CachedRemoteStandaloneSession,
  type RemoteStandaloneScanPayload,
  type RemoteStandaloneTranscriptPayload,
} from '../enrichment/remote-standalone.js';
import type { StandaloneAgentSession } from '../enrichment/standalone-agent.js';
import {
  buildCompactPreview,
  cleanSingleLineText,
  formatToolCallProgress,
  stripAnsi,
} from '../enrichment/terminal-cleaner.js';
import type { NativeEnrichmentSignal } from '../engine/state-machine.js';
import {
  parseCreatedPaneOutput,
  parseMovedPaneOutput,
  parsePaneGeometries,
  planNextPaneSplit,
  shellQuoteRemotePath,
  TMUX_CREATED_PANE_FORMAT,
  TMUX_MOVE_SOURCE_META_FORMAT,
  TMUX_MOVE_TARGET_WINDOW_META_FORMAT,
  TMUX_WINDOW_META_FORMAT,
  TMUX_WINDOW_PANES_LAYOUT_FORMAT,
  validateNoControlChars,
  validateTmuxWindowId,
  type PaneSplitPlan,
} from './pane-layout.js';
import {
  buildRemoteListPathsCommand,
  parseRemoteListPathsOutput,
} from './path-suggest.js';
import {
  chunkUtf8Buffer,
  clampCaptureLines,
  delay,
  isTmuxNoServerError,
  parseTmuxListPanes,
  shellQuote,
  TMUX_LIST_PANES_FORMAT,
  validateTmuxPaneId,
  validateTmuxSessionName,
} from './tmux-parser.js';
import type {
  CaptureResult,
  CreatedTmuxPane,
  HostDriver,
  HostDriverStatus,
  MovedTmuxPane,
  MovePaneTarget,
  NewPaneOptions,
  NewPaneTarget,
  NewWindowOptions,
  PaneFrameResult,
  PaneZoomResult,
  PasteImageResult,
  RawTmuxPane,
} from './types.js';

const execFileAsync = promisify(execFile);

const SSH_MOUSE_WHEEL_RE = /\x1b\[<(?:64|65);|\x1b\[M[\x60\x61]/;

/**
 * Returns the remote post-input repaint sleep duration (seconds) before capturing the pane frame:
 * - `0.04` (40ms) for SGR/X10 mouse wheel sequences so Ink/React TUIs (`agy`/`claude`/`codex`)
 *   finish repainting before capture instead of returning a stale identical frame.
 * - `0.02` (20ms) for regular interactive keystrokes.
 */
export function getSshPostInputSleepSec(data: string): string {
  return SSH_MOUSE_WHEEL_RE.test(data) ? '0.04' : '0.02';
}

interface ExecError extends Error {
  code?: string | number;
  stderr?: string;
  stdout?: string;
}

export interface SshTmuxDriverOptions {
  hostId: string;
  sshHost: string;
  sshPort?: number;
  sshUser?: string;
  controlDir: string;
}

export interface RemoteAgyEnrichmentResult {
  byConvId: Map<string, NativeEnrichmentSignal>;
  pidToConvId: Map<number, string>;
  pidToVariant: Map<number, string>;
}

/**
 * Builds the single-RTT remote tmux command that loads stdin into a temporary named
 * buffer and atomically pastes it with `-d -p` (respecting pane bracketed-paste mode
 * and cleaning up the named buffer on failure).
 */
export function buildRemotePasteCommand(paneId: string, bufferName: string): string {
  validateTmuxPaneId(paneId);
  const qb = shellQuote(bufferName);
  const qp = shellQuote(paneId);
  return (
    `tmux load-buffer -b ${qb} - && ` +
    `(tmux paste-buffer -d -p -b ${qb} -t ${qp} || { tmux delete-buffer -b ${qb} 2>/dev/null || true; exit 1; })`
  );
}

/**
 * Builds the safely quoted single-RTT remote command to create a new window
 * (or new detached session if the target session does not yet exist).
 * Always starts the user's interactive login shell and launches any startup
 * command via `tmux send-keys` so `~/.zshrc` / `~/.bashrc` PATH, nvm, conda,
 * and aliases are loaded and the pane stays alive even if the command exits.
 */
export function buildRemoteCreateWindowCommand(
  sessionName: string,
  opts?: NewWindowOptions
): string {
  validateTmuxSessionName(sessionName);
  const cleanSession = sessionName.trim();
  const cleanWinName = opts?.windowName?.trim() || undefined;
  const cleanCwd = opts?.cwd?.trim() || undefined;
  const cleanCmd = opts?.command?.trim() || undefined;
  if (cleanWinName) validateNoControlChars(cleanWinName, 'windowName');
  if (cleanCwd) validateNoControlChars(cleanCwd, 'cwd');
  if (cleanCmd) validateNoControlChars(cleanCmd, 'command');

  const extra: string[] = [];
  if (cleanWinName) extra.push('-n', shellQuote(cleanWinName));
  if (cleanCwd) extra.push('-c', shellQuoteRemotePath(cleanCwd));
  const extraStr = extra.length > 0 ? ` ${extra.join(' ')}` : '';
  const qFmt = shellQuote(TMUX_CREATED_PANE_FORMAT);
  const qExact = shellQuote(`=${cleanSession}`);
  const qSess = shellQuote(cleanSession);

  const createBlock =
    `if tmux has-session -t ${qExact} 2>/dev/null; then ` +
    `tmux new-window -P -F ${qFmt} -t ${qExact}${extraStr}; ` +
    `else tmux new-session -d -P -F ${qFmt} -s ${qSess}${extraStr}; fi`;

  if (!cleanCmd) {
    return createBlock;
  }

  return (
    `_am_out=$(${createBlock}) && { ` +
    `_am_pid=$(printf '%s\\n' "$_am_out" | head -n1 | cut -f1); ` +
    `tmux send-keys -t "$_am_pid" -l -- ${shellQuote(cleanCmd)} && ` +
    `tmux send-keys -t "$_am_pid" C-m; ` +
    `printf '%s\\n' "$_am_out"; }`
  );
}

/**
 * Builds the safely quoted remote command that inspects the target window,
 * unzooms it if `window_zoomed_flag` is set, and lists real pane coordinates.
 */
export function buildRemoteInspectAndUnzoomWindowCommand(windowTarget: string): string {
  validateNoControlChars(windowTarget, 'windowTarget');
  const qTarget = shellQuote(windowTarget);
  const qMetaFmt = shellQuote(TMUX_WINDOW_META_FORMAT);
  const qLayoutFmt = shellQuote(TMUX_WINDOW_PANES_LAYOUT_FORMAT);
  return (
    `_am_meta=$(tmux display-message -p -t ${qTarget} ${qMetaFmt}) && ` +
    `_am_wid=$(printf '%s\\n' "$_am_meta" | head -n1 | cut -f1) && ` +
    `_am_z=$(printf '%s\\n' "$_am_meta" | head -n1 | cut -f4) && ` +
    `if [ "$_am_z" = "1" ]; then tmux resize-pane -Z -t "$_am_wid"; fi && ` +
    `tmux list-panes -t "$_am_wid" -F ${qLayoutFmt}`
  );
}

/**
 * Builds the safely quoted remote command that runs optional pre-split resizes,
 * executes `tmux split-window` with the user's default interactive login shell,
 * applies best-effort vertical rebalancing, sends any startup command via
 * `tmux send-keys`, and prints the created pane metadata line to stdout.
 */
export function buildRemoteSplitPaneCommand(plan: PaneSplitPlan, opts?: NewPaneOptions): string {
  validateTmuxPaneId(plan.targetPaneId);
  const cleanCwd = opts?.cwd?.trim() || undefined;
  const cleanCmd = opts?.command?.trim() || undefined;
  if (cleanCwd) validateNoControlChars(cleanCwd, 'cwd');
  if (cleanCmd) validateNoControlChars(cleanCmd, 'command');

  const preParts = plan.preSplitResize.map((step) => {
    validateTmuxPaneId(step.paneId);
    const h = Math.max(1, Math.floor(step.targetHeight));
    return `tmux resize-pane -t ${shellQuote(step.paneId)} -y ${h} >/dev/null 2>&1 || true`;
  });

  const splitParts = ['tmux', 'split-window', plan.direction === 'h' ? '-h' : '-v'];
  if (plan.fullWindow) splitParts.push('-f');
  splitParts.push(
    '-P',
    '-F',
    shellQuote(TMUX_CREATED_PANE_FORMAT),
    '-t',
    shellQuote(plan.targetPaneId)
  );
  if (cleanCwd) splitParts.push('-c', shellQuoteRemotePath(cleanCwd));

  const rebalParts = plan.rebalance.map((step) => {
    validateTmuxPaneId(step.paneId);
    const h = Math.max(1, Math.floor(step.targetHeight));
    return `tmux resize-pane -t ${shellQuote(step.paneId)} -y ${h} >/dev/null 2>&1 || true`;
  });

  const launchPart = cleanCmd
    ? `_am_pid=$(printf '%s\\n' "$_am_out" | head -n1 | cut -f1); ` +
      `tmux send-keys -t "$_am_pid" -l -- ${shellQuote(cleanCmd)} && ` +
      `tmux send-keys -t "$_am_pid" C-m; `
    : '';

  const prePrefix = preParts.length > 0 ? `{ ${preParts.join('; ')}; }; ` : '';
  const rebalPrefix = rebalParts.length > 0 ? `${rebalParts.join('; ')}; ` : '';
  return `${prePrefix}_am_out=$(${splitParts.join(' ')}) && { ${rebalPrefix}${launchPart}printf '%s\\n' "$_am_out"; }`;
}

/**
 * Builds a single-RTT safely quoted remote command that moves a pane into a new window
 * inside `sessionName`, unzooming the source window if needed and choosing `move-window`
 * for sole-pane windows vs `break-pane` for split panes.
 */
export function buildRemoteMovePaneToSessionCommand(
  sourcePaneId: string,
  sessionName: string
): string {
  validateTmuxPaneId(sourcePaneId);
  validateTmuxSessionName(sessionName);
  const cleanSession = sessionName.trim();
  const qp = shellQuote(sourcePaneId);
  const qExact = shellQuote(`=${cleanSession}`);
  const qTargetSessColon = shellQuote(`=${cleanSession}:`);
  const qSess = shellQuote(cleanSession);
  const qSrcFmt = shellQuote(TMUX_MOVE_SOURCE_META_FORMAT);
  const qOutFmt = shellQuote(TMUX_CREATED_PANE_FORMAT);

  return (
    `{ tmux has-session -t ${qExact} 2>/dev/null || { printf 'Target tmux session not found: %s\\n' ${qSess} >&2; exit 1; }; } && ` +
    `_am_src=$(tmux display-message -p -t ${qp} ${qSrcFmt}) && ` +
    `_am_swid=$(printf '%s\\n' "$_am_src" | head -n1 | cut -f2) && ` +
    `_am_spcnt=$(printf '%s\\n' "$_am_src" | head -n1 | cut -f4) && ` +
    `_am_sz=$(printf '%s\\n' "$_am_src" | head -n1 | cut -f5) && ` +
    `_am_ssess=$(printf '%s\\n' "$_am_src" | head -n1 | cut -f6-) && ` +
    `if [ "$_am_sz" = "1" ] && [ "\${_am_spcnt:-1}" -gt 1 ] 2>/dev/null; then tmux resize-pane -Z -t "$_am_swid"; fi && ` +
    `if [ "\${_am_spcnt:-1}" -le 1 ] 2>/dev/null; then ` +
    `if [ "$_am_ssess" != ${qSess} ]; then tmux move-window -d -s "$_am_swid" -t ${qTargetSessColon}; fi; ` +
    `else tmux break-pane -d -s ${qp} -t ${qTargetSessColon}; fi && ` +
    `tmux display-message -p -t ${qp} ${qOutFmt}`
  );
}

/**
 * Builds the safely quoted remote inspect/unzoom command prior to joining a pane into an existing window.
 * Outputs `SAME\n<pane-meta>` if the pane is already in the target window, or `LAYOUT\n<list-panes>` otherwise.
 */
export function buildRemoteInspectMoveToWindowCommand(
  sourcePaneId: string,
  sessionName: string,
  windowId: string
): string {
  validateTmuxPaneId(sourcePaneId);
  validateTmuxSessionName(sessionName);
  validateTmuxWindowId(windowId);
  const cleanSession = sessionName.trim();
  const qp = shellQuote(sourcePaneId);
  const qw = shellQuote(windowId);
  const qSess = shellQuote(cleanSession);
  const qSrcFmt = shellQuote(TMUX_MOVE_SOURCE_META_FORMAT);
  const qTargetFmt = shellQuote(TMUX_MOVE_TARGET_WINDOW_META_FORMAT);
  const qLayoutFmt = shellQuote(TMUX_WINDOW_PANES_LAYOUT_FORMAT);
  const qOutFmt = shellQuote(TMUX_CREATED_PANE_FORMAT);

  return (
    `_am_src=$(tmux display-message -p -t ${qp} ${qSrcFmt}) && ` +
    `_am_swid=$(printf '%s\\n' "$_am_src" | head -n1 | cut -f2) && ` +
    `_am_spcnt=$(printf '%s\\n' "$_am_src" | head -n1 | cut -f4) && ` +
    `_am_sz=$(printf '%s\\n' "$_am_src" | head -n1 | cut -f5) && ` +
    `_am_tgt=$(tmux display-message -p -t ${qw} ${qTargetFmt}) && ` +
    `_am_twid=$(printf '%s\\n' "$_am_tgt" | head -n1 | cut -f1) && ` +
    `_am_tz=$(printf '%s\\n' "$_am_tgt" | head -n1 | cut -f3) && ` +
    `_am_tsess=$(printf '%s\\n' "$_am_tgt" | head -n1 | cut -f4-) && ` +
    `if [ "$_am_tsess" != ${qSess} ]; then printf 'Target window belongs to session %s, not %s\\n' "$_am_tsess" ${qSess} >&2; exit 1; fi && ` +
    `if [ "$_am_swid" = "$_am_twid" ]; then printf 'SAME\\n' && tmux display-message -p -t ${qp} ${qOutFmt}; else ` +
    `if [ "$_am_sz" = "1" ] && [ "\${_am_spcnt:-1}" -gt 1 ] 2>/dev/null; then tmux resize-pane -Z -t "$_am_swid"; fi && ` +
    `if [ "$_am_tz" = "1" ]; then tmux resize-pane -Z -t "$_am_twid"; fi && ` +
    `printf 'LAYOUT\\n' && tmux list-panes -t "$_am_twid" -F ${qLayoutFmt}; fi`
  );
}

/**
 * Builds the safely quoted remote command that joins `sourcePaneId` into the planned target pane
 * with optional pre-split resize and post-join vertical column rebalancing, then outputs updated pane metadata.
 */
export function buildRemoteJoinPaneCommand(sourcePaneId: string, plan: PaneSplitPlan): string {
  validateTmuxPaneId(sourcePaneId);
  validateTmuxPaneId(plan.targetPaneId);
  const qp = shellQuote(sourcePaneId);
  const qOutFmt = shellQuote(TMUX_CREATED_PANE_FORMAT);

  const preParts = plan.preSplitResize.map((step) => {
    validateTmuxPaneId(step.paneId);
    const h = Math.max(1, Math.floor(step.targetHeight));
    return `tmux resize-pane -t ${shellQuote(step.paneId)} -y ${h} >/dev/null 2>&1 || true`;
  });

  const joinParts = ['tmux', 'join-pane', '-d', plan.direction === 'h' ? '-h' : '-v'];
  if (plan.fullWindow) joinParts.push('-f');
  joinParts.push('-s', qp, '-t', shellQuote(plan.targetPaneId));

  const rebalParts = plan.rebalance.map((step) => {
    validateTmuxPaneId(step.paneId);
    const h = Math.max(1, Math.floor(step.targetHeight));
    return `tmux resize-pane -t ${shellQuote(step.paneId)} -y ${h} >/dev/null 2>&1 || true`;
  });

  const prePrefix = preParts.length > 0 ? `{ ${preParts.join('; ')}; }; ` : '';
  const rebalPrefix = rebalParts.length > 0 ? `${rebalParts.join('; ')}; ` : '';
  return `${prePrefix}${joinParts.join(' ')} && { ${rebalPrefix}tmux display-message -p -t ${qp} ${qOutFmt}; }`;
}

export class SshTmuxDriver implements HostDriver {
  public readonly hostId: string;
  public readonly isLocal = false;

  private readonly sshHost: string;
  private readonly sshPort?: number;
  private readonly sshUser?: string;
  private readonly controlPathPattern: string;

  private status: HostDriverStatus = {
    connectionState: 'disconnected',
    latencyMs: null,
    lastSeenAt: null,
    errorMessage: null,
  };

  constructor(options: SshTmuxDriverOptions) {
    this.hostId = options.hostId;
    this.sshHost = options.sshHost.trim();
    this.sshPort = options.sshPort;
    this.sshUser = options.sshUser?.trim() || undefined;

    // Linux sockaddr_un.sun_path is limited to 107 chars (+ NUL), and OpenSSH appends a
    // 17-char temporary suffix during bind(). Keep directory + socket name well below 80 bytes.
    const uid = typeof process.getuid === 'function' ? String(process.getuid()) : 'u';
    const fallbackDir = path.join(os.tmpdir(), `am-ssh-${uid}`);
    const safeControlDir = Buffer.byteLength(options.controlDir) <= 56 ? options.controlDir : fallbackDir;

    fs.mkdirSync(safeControlDir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(safeControlDir, 0o700);
    } catch {
      // Ignore on filesystems that don't support chmod
    }
    const socketHash = crypto
      .createHash('sha256')
      .update(`${this.hostId}|${this.sshHost}|${this.sshPort ?? ''}|${this.sshUser ?? ''}`)
      .digest('hex')
      .slice(0, 16);
    this.controlPathPattern = path.join(safeControlDir, `s-${socketHash}`);
  }

  public getControlPath(): string {
    return this.controlPathPattern;
  }

  public getStatus(): HostDriverStatus {
    return { ...this.status };
  }

  private getControlBaseArgs(): string[] {
    const args = [
      '-o', 'ControlMaster=auto',
      '-o', 'ControlPersist=300',
      '-o', `ControlPath=${this.controlPathPattern}`,
      '-o', 'BatchMode=yes',
      '-o', 'ConnectTimeout=8',
      '-o', 'ServerAliveInterval=15',
      '-o', 'ServerAliveCountMax=2',
      '-o', 'ForwardX11=no',
      '-o', 'ClearAllForwardings=yes',
    ];
    if (this.sshPort && Number.isFinite(this.sshPort)) {
      args.push('-p', String(this.sshPort));
    }
    if (this.sshUser && !this.sshHost.includes('@')) {
      args.push('-l', this.sshUser);
    }
    return args;
  }

  /** Exposed for /ws/pty to attach via ssh -tt reusing ControlMaster. */
  public getSshPtyArgs(remoteCommand: string): string[] {
    return [...this.getControlBaseArgs(), '-tt', '--', this.sshHost, remoteCommand];
  }

  private async execRemote(remoteCmd: string, timeoutMs = 10_000): Promise<string> {
    const args = [...this.getControlBaseArgs(), '--', this.sshHost, remoteCmd];
    const { stdout } = await execFileAsync('ssh', args, {
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      encoding: 'utf8',
    });
    return stdout;
  }

  private execRemoteWithStdin(remoteCmd: string, stdinText: string, timeoutMs = 10_000): Promise<void> {
    return new Promise((resolve, reject) => {
      const args = [...this.getControlBaseArgs(), '--', this.sshHost, remoteCmd];
      const child = spawn('ssh', args, { stdio: ['pipe', 'pipe', 'pipe'] });
      let stderr = '';

      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`SSH remote command timed out for ${this.sshHost}`));
      }, timeoutMs);

      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });

      child.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });

      child.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0) {
          resolve();
        } else {
          reject(new Error(stderr.trim() || `SSH command exited with code ${code}`));
        }
      });

      child.stdin.on('error', () => {
        // Ignore EPIPE if remote command exits before consuming stdin; close handler reports exit error
      });

      child.stdin.write(stdinText, 'utf8');
      child.stdin.end();
    });
  }

  private execRemoteWithStdinCapture(
    remoteCmd: string,
    stdinText: string,
    timeoutMs = 10_000
  ): Promise<string> {
    return new Promise((resolve, reject) => {
      const args = [...this.getControlBaseArgs(), '--', this.sshHost, remoteCmd];
      const child = spawn('ssh', args, { stdio: ['pipe', 'pipe', 'pipe'] });
      const stdoutChunks: Buffer[] = [];
      let stdoutBytes = 0;
      const MAX_STDOUT_BYTES = 8 * 1024 * 1024;
      let stderr = '';
      let settled = false;

      const finish = (err: Error | null, out?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve(out ?? '');
      };

      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        finish(new Error(`SSH remote command timed out for ${this.sshHost}`));
      }, timeoutMs);

      child.stdin.on('error', () => {
        // Ignore EPIPE if remote command exits early; close handler reports exit error
      });

      child.stdout.on('data', (chunk: Buffer) => {
        stdoutBytes += chunk.length;
        if (stdoutBytes > MAX_STDOUT_BYTES) {
          child.kill('SIGKILL');
          finish(new Error(`SSH remote output exceeded maxBuffer for ${this.sshHost}`));
          return;
        }
        stdoutChunks.push(chunk);
      });

      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });

      child.on('error', (err) => {
        finish(err);
      });

      child.on('close', (code) => {
        if (code === 0) {
          finish(null, Buffer.concat(stdoutChunks).toString('utf8'));
        } else {
          finish(new Error(stderr.trim() || `SSH command exited with code ${code}`));
        }
      });

      child.stdin.write(stdinText, 'utf8');
      child.stdin.end();
    });
  }

  public async listPanes(): Promise<RawTmuxPane[]> {
    const startedAt = Date.now();
    if (this.status.connectionState === 'disconnected') {
      this.status = { ...this.status, connectionState: 'connecting' };
    }

    const remoteCmd = `tmux list-panes -a -F ${shellQuote(TMUX_LIST_PANES_FORMAT)}`;
    try {
      const stdout = await this.execRemote(remoteCmd, 10_000);
      const latencyMs = Math.max(0, Date.now() - startedAt);
      this.status = {
        connectionState: 'connected',
        latencyMs,
        lastSeenAt: Date.now(),
        errorMessage: null,
      };
      return parseTmuxListPanes(stdout);
    } catch (err) {
      const e = err as ExecError;
      const errText = `${e.stderr ?? ''} ${e.message ?? ''}`.trim();
      // Exit code 1 from remote tmux when no server is running, or exit code 127 when tmux is not installed
      // (as opposed to SSH transport exit code 255) — keep host connected so remote standalone agents still work.
      if (
        e.code !== 255 &&
        (isTmuxNoServerError(errText) || /tmux:.*(?:not found|no such file)/i.test(errText))
      ) {
        this.status = {
          connectionState: 'connected',
          latencyMs: Math.max(0, Date.now() - startedAt),
          lastSeenAt: Date.now(),
          errorMessage: null,
        };
        return [];
      }

      const concise = (e.stderr?.trim() || e.message || 'SSH connection failed')
        .split(/\r?\n/)
        .filter(Boolean)
        .slice(-2)
        .join(' | ')
        .slice(0, 240);

      this.status = {
        connectionState: 'error',
        latencyMs: null,
        lastSeenAt: this.status.lastSeenAt,
        errorMessage: concise,
      };
      throw new Error(concise);
    }
  }

  public async capturePane(paneId: string, lines = 300): Promise<CaptureResult> {
    validateTmuxPaneId(paneId);
    const n = clampCaptureLines(lines);
    const remoteCmd = `tmux capture-pane -e -p -S -${n} -t ${shellQuote(paneId)}`;
    const ansi = await this.execRemote(remoteCmd, 8000);
    return {
      ansi,
      plain: stripAnsi(ansi),
    };
  }

  /**
   * Captures plain text of multiple panes in a single SSH ControlMaster command,
   * avoiding parallel SSH channel/handshake spikes on remote hosts.
   */
  public async capturePanesBatch(paneIds: string[], lines = 160): Promise<Map<string, string> | null> {
    const uniqueIds = [...new Set(paneIds)].slice(0, 64);
    if (uniqueIds.length === 0) return new Map();
    for (const id of uniqueIds) {
      validateTmuxPaneId(id);
    }
    const n = clampCaptureLines(lines);
    const sep = `<<<AM_CAP_${crypto.randomBytes(6).toString('hex')}>>>`;
    const parts = uniqueIds.map(
      (id) =>
        `printf '\\n%s:%s\\n' ${shellQuote(sep)} ${shellQuote(id)}; tmux capture-pane -p -S -${n} -t ${shellQuote(id)} 2>/dev/null || true`
    );
    try {
      const stdout = await this.execRemote(parts.join('; '), 10_000);
      const result = new Map<string, string>();
      const marker = `\n${sep}:`;
      const chunks = stdout.split(marker);
      for (let i = 1; i < chunks.length; i++) {
        const chunk = chunks[i];
        const nlIdx = chunk.indexOf('\n');
        if (nlIdx < 0) continue;
        const paneId = chunk.slice(0, nlIdx).trim();
        const body = chunk.slice(nlIdx + 1);
        if (paneId) {
          result.set(paneId, stripAnsi(body));
        }
      }
      return result;
    } catch {
      return null;
    }
  }

  private buildCaptureFrameCommand(
    paneId: string,
    historyLines: number,
    sep: string
  ): string {
    const n = historyLines <= 0 ? 0 : clampCaptureLines(historyLines);
    const qp = shellQuote(paneId);
    const fmt = shellQuote('#{pane_width}\t#{pane_height}\t#{cursor_x}\t#{cursor_y}\t#{cursor_flag}\t#{alternate_on}\t#{history_size}\t#{mouse_any_flag}\t#{mouse_button_flag}\t#{mouse_standard_flag}\t#{mouse_sgr_flag}');
    const historyCmd =
      n > 0
        ? ` && alt=$(printf '%s' "$meta" | cut -f6); hs=$(printf '%s' "$meta" | cut -f7); ` +
          `if [ "$alt" != "1" ] && [ "\${hs:-0}" -gt 0 ] 2>/dev/null; then tmux capture-pane -e -p -S -${n} -E -1 -t ${qp} 2>/dev/null || true; fi`
        : '';
    return (
      `meta=$(tmux display-message -p -t ${qp} ${fmt}) && ` +
      `printf '%s\\n%s\\n' "$meta" ${shellQuote(sep)} && ` +
      `tmux capture-pane -e -p -t ${qp} && ` +
      `printf '%s\\n' ${shellQuote(sep)}` +
      historyCmd
    );
  }

  private parseCapturedFrameOutput(raw: string, sep: string): PaneFrameResult {
    const firstIdx = raw.indexOf(`\n${sep}\n`);
    if (firstIdx < 0) {
      throw new Error('Failed to parse remote pane frame');
    }
    const metaLine = raw.slice(0, firstIdx).trim();
    const rest = raw.slice(firstIdx + sep.length + 2);
    const secondIdx = rest.indexOf(`${sep}\n`);
    const screenAnsi = secondIdx >= 0 ? rest.slice(0, secondIdx) : rest;
    const historyAnsi = secondIdx >= 0 ? rest.slice(secondIdx + sep.length + 1) : '';

    const parts = metaLine.split('\t');
    return {
      width: Math.max(20, Number.parseInt(parts[0] ?? '80', 10) || 80),
      height: Math.max(5, Number.parseInt(parts[1] ?? '24', 10) || 24),
      cursorX: Math.max(0, Number.parseInt(parts[2] ?? '0', 10) || 0),
      cursorY: Math.max(0, Number.parseInt(parts[3] ?? '0', 10) || 0),
      cursorVisible: parts[4] !== '0',
      alternateOn: parts[5] === '1',
      mouseEnabled: parts[7] === '1' || parts[8] === '1' || parts[9] === '1',
      mouseSgr: parts[10] === '1',
      historyAnsi,
      screenAnsi,
    };
  }

  public async capturePaneFrame(paneId: string, historyLines = 400): Promise<PaneFrameResult> {
    validateTmuxPaneId(paneId);
    const sep = `<<<AM_FRAME_${crypto.randomBytes(6).toString('hex')}>>>`;
    const remoteCmd = this.buildCaptureFrameCommand(paneId, historyLines, sep);
    const raw = await this.execRemote(remoteCmd, 8000);
    return this.parseCapturedFrameOutput(raw, sep);
  }

  public async sendRawInput(paneId: string, data: string): Promise<void> {
    validateTmuxPaneId(paneId);
    if (!data) return;
    const chunks = chunkUtf8Buffer(Buffer.from(data, 'utf8'), 2048);
    for (const slice of chunks) {
      const hexArgs: string[] = [];
      for (const byte of slice) {
        hexArgs.push(byte.toString(16).padStart(2, '0'));
      }
      await this.execRemote(`tmux send-keys -t ${shellQuote(paneId)} -H ${hexArgs.join(' ')}`, 6000);
    }
  }

  public async sendRawInputAndCapture(
    paneId: string,
    data: string,
    historyLines = 400
  ): Promise<PaneFrameResult> {
    validateTmuxPaneId(paneId);
    if (!data) {
      return this.capturePaneFrame(paneId, historyLines);
    }
    const buf = Buffer.from(data, 'utf8');
    const CHUNK_SIZE = 2048;
    if (buf.length > CHUNK_SIZE) {
      await this.sendRawInput(paneId, data);
      return this.capturePaneFrame(paneId, historyLines);
    }

    const hexArgs: string[] = [];
    for (const byte of buf) {
      hexArgs.push(byte.toString(16).padStart(2, '0'));
    }
    const sep = `<<<AM_FRAME_${crypto.randomBytes(6).toString('hex')}>>>`;
    const qp = shellQuote(paneId);
    const captureCmd = this.buildCaptureFrameCommand(paneId, historyLines, sep);
    const sleepSec = getSshPostInputSleepSec(data);
    // Single SSH ControlMaster round-trip: inject input, allow TUI to repaint
    // (40ms for mouse wheel so Ink/React TUIs finish redrawing, 20ms for regular keys),
    // and capture frame immediately.
    const combinedCmd = `tmux send-keys -t ${qp} -H ${hexArgs.join(' ')} && sleep ${sleepSec} && ${captureCmd}`;
    const raw = await this.execRemote(combinedCmd, 8000);
    return this.parseCapturedFrameOutput(raw, sep);
  }

  public buildPasteAndCaptureCommand(
    paneId: string,
    bufferName: string,
    historyLines: number,
    sep: string
  ): string {
    const pasteCmd = buildRemotePasteCommand(paneId, bufferName);
    const captureCmd = this.buildCaptureFrameCommand(paneId, historyLines, sep);
    return `${pasteCmd} && sleep 0.03 && ${captureCmd}`;
  }

  public async pasteText(paneId: string, text: string): Promise<void> {
    validateTmuxPaneId(paneId);
    const normalized = normalizePasteForTmux(text);
    if (!normalized) return;

    const bufferName = `_am_buf_${crypto.randomBytes(6).toString('hex')}`;
    const remoteCmd = buildRemotePasteCommand(paneId, bufferName);
    await this.execRemoteWithStdin(remoteCmd, normalized, 10_000);
  }

  public async pasteTextAndCapture(
    paneId: string,
    text: string,
    historyLines = 400
  ): Promise<PaneFrameResult> {
    validateTmuxPaneId(paneId);
    const normalized = normalizePasteForTmux(text);
    if (!normalized) {
      return this.capturePaneFrame(paneId, historyLines);
    }

    const bufferName = `_am_buf_${crypto.randomBytes(6).toString('hex')}`;
    const sep = `<<<AM_FRAME_${crypto.randomBytes(6).toString('hex')}>>>`;
    const combinedCmd = this.buildPasteAndCaptureCommand(paneId, bufferName, historyLines, sep);
    // Single SSH ControlMaster round-trip: load-buffer from stdin, paste-buffer -d -p, repaint wait, capture frame
    const raw = await this.execRemoteWithStdinCapture(combinedCmd, normalized, 12_000);
    return this.parseCapturedFrameOutput(raw, sep);
  }

  public async pasteImage(
    paneId: string,
    imageBytes: Buffer,
    mimeType: string
  ): Promise<PasteImageResult> {
    validateTmuxPaneId(paneId);
    const extMap: Record<string, string> = {
      'image/png': 'png',
      'image/jpeg': 'jpg',
      'image/webp': 'webp',
      'image/gif': 'gif',
      'image/bmp': 'bmp',
    };
    const ext = extMap[mimeType] ?? 'png';
    const remotePath = `/tmp/am-paste/img-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.${ext}`;
    const qr = shellQuote(remotePath);
    const writeCmd = `mkdir -p /tmp/am-paste && chmod 700 /tmp/am-paste && base64 -d > ${qr} && chmod 600 ${qr}`;
    await this.execRemoteWithStdin(writeCmd, imageBytes.toString('base64'), 30_000);
    await this.pasteText(paneId, `${remotePath} `);
    return { mode: 'path', path: remotePath };
  }

  public async sendText(paneId: string, text: string, submit = true): Promise<void> {
    validateTmuxPaneId(paneId);
    const normalized = text.replace(/\r\n/g, '\n');

    if (normalized.length > 0) {
      const hasLineBreak = normalized.includes('\n') || normalized.includes('\r');
      if (hasLineBreak || shouldUseAtomicPaste(normalized, { allowBareLineBreak: true })) {
        await this.pasteText(paneId, normalized);
      } else {
        const remoteCmd = `tmux send-keys -t ${shellQuote(paneId)} -l -- ${shellQuote(normalized)}`;
        await this.execRemote(remoteCmd, 8000);
      }
    }

    if (submit) {
      await delay(50);
      await this.execRemote(`tmux send-keys -t ${shellQuote(paneId)} Enter`, 6000);
    }
  }

  public async sendKey(paneId: string, tmuxKey: string): Promise<void> {
    validateTmuxPaneId(paneId);
    if (!ALLOWED_TMUX_KEYS.has(tmuxKey)) {
      throw new Error(`Disallowed tmux key: ${tmuxKey}`);
    }
    const remoteCmd = `tmux send-keys -t ${shellQuote(paneId)} ${shellQuote(tmuxKey)}`;
    await this.execRemote(remoteCmd, 6000);
  }

  public async newWindow(sessionName: string, opts?: NewWindowOptions): Promise<void> {
    await this.createWindow(sessionName, opts);
  }

  public async createWindow(
    sessionName: string,
    opts?: NewWindowOptions
  ): Promise<CreatedTmuxPane> {
    const cmd = buildRemoteCreateWindowCommand(sessionName, opts);
    const stdout = await this.execRemote(cmd, 10_000);
    return parseCreatedPaneOutput(stdout);
  }

  public async createPaneInWindow(
    target: NewPaneTarget,
    opts?: NewPaneOptions
  ): Promise<CreatedTmuxPane> {
    validateTmuxSessionName(target.sessionName);
    const cleanSession = target.sessionName.trim();

    let windowTarget: string;
    if (target.windowId?.trim()) {
      const wid = target.windowId.trim();
      validateTmuxWindowId(wid);
      windowTarget = wid;
    } else if (
      typeof target.windowIndex === 'number' &&
      Number.isInteger(target.windowIndex) &&
      target.windowIndex >= 0
    ) {
      windowTarget = `=${cleanSession}:${target.windowIndex}`;
    } else {
      throw new Error('Either windowId or windowIndex is required when creating a pane');
    }

    const inspectCmd = buildRemoteInspectAndUnzoomWindowCommand(windowTarget);
    const layoutRaw = await this.execRemote(inspectCmd, 8000);
    const panes = parsePaneGeometries(layoutRaw);
    const plan = planNextPaneSplit(panes);

    const splitCmd = buildRemoteSplitPaneCommand(plan, opts);
    const createdRaw = await this.execRemote(splitCmd, 10_000);
    return parseCreatedPaneOutput(createdRaw);
  }

  public async movePane(sourcePaneId: string, target: MovePaneTarget): Promise<MovedTmuxPane> {
    validateTmuxPaneId(sourcePaneId);
    validateTmuxSessionName(target.sessionName);
    if (target.tmuxSocket) {
      throw new Error('Cannot move pane across different tmux sockets');
    }

    if (target.windowId !== undefined) {
      const cleanWindowId = target.windowId.trim();
      validateTmuxWindowId(cleanWindowId);
      const inspectCmd = buildRemoteInspectMoveToWindowCommand(
        sourcePaneId,
        target.sessionName,
        cleanWindowId
      );
      const inspectOut = await this.execRemote(inspectCmd, 10_000);
      const nlIdx = inspectOut.indexOf('\n');
      const modeLine = (nlIdx >= 0 ? inspectOut.slice(0, nlIdx) : inspectOut).trim();
      const body = nlIdx >= 0 ? inspectOut.slice(nlIdx + 1) : '';

      if (modeLine === 'SAME') {
        return parseMovedPaneOutput(body);
      }
      if (modeLine !== 'LAYOUT') {
        throw new Error(`Unexpected remote move-pane inspect output: ${modeLine}`);
      }

      const panes = parsePaneGeometries(body);
      const plan = planNextPaneSplit(panes);
      const joinCmd = buildRemoteJoinPaneCommand(sourcePaneId, plan);
      const movedRaw = await this.execRemote(joinCmd, 10_000);
      return parseMovedPaneOutput(movedRaw);
    }

    const moveCmd = buildRemoteMovePaneToSessionCommand(sourcePaneId, target.sessionName);
    const movedRaw = await this.execRemote(moveCmd, 10_000);
    return parseMovedPaneOutput(movedRaw);
  }

  public async listPaths(query: string, limit?: number): Promise<HostPathsResponse> {
    validateNoControlChars(query, 'query');
    const cmd = buildRemoteListPathsCommand(query, limit);
    const stdout = await this.execRemote(cmd, 5000);
    return parseRemoteListPathsOutput(stdout, query);
  }

  public async listAgyVariants(): Promise<AgyVariantInfo[]> {
    return discoverRemoteAgyVariants((cmd, timeoutMs) => this.execRemote(cmd, timeoutMs));
  }

  public createAgySwitchTransport(paneId: string): AgySwitchTransport {
    validateTmuxPaneId(paneId);
    return createRemoteAgySwitchTransport(paneId, (cmd, timeoutMs) =>
      this.execRemote(cmd, timeoutMs)
    );
  }

  public invalidateRemoteAgyCache(): void {
    this.remoteEnrichCache = {
      fetchedAt: 0,
      key: '',
      data: { byConvId: new Map(), pidToConvId: new Map(), pidToVariant: new Map() },
    };
  }

  public async renameSession(oldName: string, newName: string): Promise<void> {
    validateTmuxSessionName(oldName);
    validateTmuxSessionName(newName);
    const cleanOld = oldName.trim();
    const cleanNew = newName.trim();
    if (cleanOld === cleanNew) return;
    await this.execRemote(
      `tmux rename-session -t ${shellQuote(`=${cleanOld}`)} ${shellQuote(cleanNew)}`,
      6000
    );
  }

  public async toggleZoomPane(paneId: string): Promise<void> {
    validateTmuxPaneId(paneId);
    const qp = shellQuote(paneId);
    const fmt = shellQuote('#{window_zoomed_flag}\t#{pane_active}');
    const meta = (await this.execRemote(`tmux display-message -p -t ${qp} ${fmt}`, 6000)).trim();
    const [z, a] = meta.split('\t');
    await this.setPaneZoom(paneId, !(z === '1' && a === '1'));
  }

  public async setPaneZoom(paneId: string, zoomed: boolean): Promise<PaneZoomResult> {
    validateTmuxPaneId(paneId);
    const qp = shellQuote(paneId);
    const fmt = shellQuote('#{window_zoomed_flag}\t#{pane_active}\t#{window_panes}\t#{window_id}');
    const want = zoomed ? '1' : '0';
    // Always use `select-pane` before `resize-pane -Z` (never target a hidden pane with -Z)
    // and target window_id when unzooming.
    const remoteCmd =
      `meta=$(tmux display-message -p -t ${qp} ${fmt}) && ` +
      `z=$(printf '%s' "$meta" | cut -f1); a=$(printf '%s' "$meta" | cut -f2); n=$(printf '%s' "$meta" | cut -f3); wid=$(printf '%s' "$meta" | cut -f4); ` +
      `if [ "\${n:-1}" -le 1 ] 2>/dev/null; then printf '0\\t0\\n'; ` +
      `elif [ ${want} = "1" ]; then ` +
        `if [ "$z" = "1" ] && [ "$a" = "1" ]; then printf '0\\t1\\n'; ` +
        `else tmux select-pane -t ${qp} && tmux resize-pane -Z -t ${qp} && printf '1\\t1\\n'; fi; ` +
      `else ` +
        `if [ "$z" = "1" ]; then tmux resize-pane -Z -t "\${wid:-${paneId}}" && printf '1\\t0\\n'; ` +
        `else printf '0\\t0\\n'; fi; ` +
      `fi`;
    const out = (await this.execRemote(remoteCmd, 6000)).trim();
    const [changedRaw, zoomedRaw] = out.split('\t');
    const changed = changedRaw === '1';
    if (changed && zoomed) {
      await delay(110);
    }
    return {
      changed,
      zoomed: zoomedRaw === '1',
    };
  }

  public async killPane(paneId: string): Promise<void> {
    validateTmuxPaneId(paneId);
    await this.execRemote(`tmux kill-pane -t ${shellQuote(paneId)}`, 6000);
  }

  private remoteEnrichCache: {
    fetchedAt: number;
    key: string;
    data: RemoteAgyEnrichmentResult;
  } = {
    fetchedAt: 0,
    key: '',
    data: { byConvId: new Map(), pidToConvId: new Map(), pidToVariant: new Map() },
  };

  /**
   * Optional batched remote Antigravity enrichment over the existing SSH ControlMaster.
   * Resolves missing conversation UUIDs and exact agy profile variants via remote /proc/<pid>
   * (cmdline + presence/*.lock + environ HOME/SWITCH_AGY_PROFILE) and reads remote
   * ~/.gemini/antigravity-cli (and ~/.agy*-home) SQLite + transcript tail + swarm state
   * in a single fast read-only python3 call (cached 4s). Silently falls back to tmux capture if unavailable.
   */
  public async enrichRemoteAgy(
    conversationIds: string[],
    pids: number[] = []
  ): Promise<RemoteAgyEnrichmentResult> {
    const validIds = [...new Set(conversationIds.filter((id) => /^[0-9a-f-]{8,}$/i.test(id)))].slice(0, 32);
    const validPids = [...new Set(pids.filter((pid) => Number.isInteger(pid) && pid > 0))].slice(0, 32);
    if (validIds.length === 0 && validPids.length === 0) {
      return { byConvId: new Map(), pidToConvId: new Map(), pidToVariant: new Map() };
    }

    const now = Date.now();
    const cacheKey = `${validIds.join(',')}|${validPids.join(',')}`;
    if (this.remoteEnrichCache.key === cacheKey && now - this.remoteEnrichCache.fetchedAt < 4000) {
      return this.remoteEnrichCache.data;
    }

    const pyScript = [
      'import datetime, glob, json, os, re, sqlite3, sys, time',
      'ids, pids = [], []',
      'for a in sys.argv[1:]:',
      '  if a.startswith("pid:"):',
      '    try:',
      '      pv = int(a[4:])',
      '      if pv > 0: pids.append(pv)',
      '    except Exception: pass',
      '  elif a:',
      '    ids.append(a)',
      'CONV_RE = re.compile(r"--(?:conversation|resume)(?:=|\\s+)([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})", re.I)',
      'PRES_RE = re.compile(r"/presence/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\\.lock$", re.I)',
      'AGY_HOME_RE = re.compile(r"/\\.agy([2-9]|[1-9]\\d+)-home/?$")',
      'AGY_VAR_RE = re.compile(r"^agy([2-9]|[1-9]\\d+)?$")',
      'AGY_CMD_RE = re.compile(r"(?:^|[\\s/])(?:agy(?:[2-9]|[1-9]\\d+)?|agy-profile|antigravity-cli)(?:\\b|[\\s.=_-])", re.I)',
      'def variant_from_env(p):',
      '  try: raw = open(f"/proc/{p}/environ", "rb").read()',
      '  except Exception: return (None, False)',
      '  prof = None; hm = None',
      '  for kv in raw.split(b"\\x00"):',
      '    if kv.startswith(b"SWITCH_AGY_PROFILE="): prof = kv[19:].decode("utf-8", "ignore").strip().lower()',
      '    elif kv.startswith(b"HOME="): hm = kv[5:].decode("utf-8", "ignore").strip()',
      '  if prof:',
      '    if prof in ("agy1", "default"): return ("agy", True)',
      '    if AGY_VAR_RE.match(prof): return (prof, True)',
      '  if hm is not None:',
      '    m = AGY_HOME_RE.search(hm)',
      '    if m: return (f"agy{m.group(1)}", True)',
      '    return ("agy", True)',
      '  return (None, False)',
      'def resolve_pid(root_pid):',
      '  vis, q = set(), [(root_pid, 0)]',
      '  pres_cid = None; cmd_fallback = None; var = None; saw_def = False',
      '  while q and len(vis) < 32:',
      '    p, d = q.pop(0)',
      '    if p in vis: continue',
      '    vis.add(p)',
      '    has_pres = False',
      '    try:',
      '      for fd in os.listdir(f"/proc/{p}/fd"):',
      '        try:',
      '          t = os.readlink(f"/proc/{p}/fd/{fd}")',
      '          m = PRES_RE.search(t)',
      '          if m:',
      '            has_pres = True',
      '            if pres_cid is None: pres_cid = m.group(1).lower()',
      '            break',
      '        except Exception: pass',
      '    except Exception: pass',
      '    cmd = ""',
      '    try:',
      '      cmd = open(f"/proc/{p}/cmdline", "rb").read().replace(b"\\x00", b" ").decode("utf-8", "ignore").strip()',
      '      if cmd_fallback is None:',
      '        m = CONV_RE.search(cmd)',
      '        if m: cmd_fallback = m.group(1).lower()',
      '    except Exception: pass',
      '    if (has_pres or AGY_CMD_RE.search(cmd)) and var is None:',
      '      v, has_ev = variant_from_env(p)',
      '      if v and v != "agy": var = v',
      '      elif v == "agy" and has_ev: saw_def = True',
      '    if pres_cid and (var is not None or saw_def): break',
      '    if d < 4:',
      '      try:',
      '        for tid in os.listdir(f"/proc/{p}/task"):',
      '          try:',
      '            for tok in open(f"/proc/{p}/task/{tid}/children").read().split():',
      '              cp = int(tok)',
      '              if cp > 0 and cp not in vis: q.append((cp, d + 1))',
      '          except Exception: pass',
      '      except Exception: pass',
      '  return (pres_cid or cmd_fallback, var or ("agy" if saw_def else None))',
      'pid_map = {}',
      'pid_var_map = {}',
      'for pv in pids:',
      '  rcid, rvar = resolve_pid(pv)',
      '  if rcid:',
      '    pid_map[str(pv)] = rcid',
      '    if rcid not in ids: ids.append(rcid)',
      '  if rvar:',
      '    pid_var_map[str(pv)] = rvar',
      'home = os.path.expanduser("~")',
      'base_dirs = [os.path.join(home, ".gemini", "antigravity-cli")] + glob.glob(os.path.join(home, ".agy*-home", ".gemini", "antigravity-cli"))',
      'db_paths = [os.path.join(bd, "conversation_summaries.db") for bd in base_dirs]',
      'def find_bdir(cid):',
      '  best_d, best_m = None, -1.0',
      '  for bd in base_dirs:',
      '    cand = os.path.join(bd, "brain", cid)',
      '    if not os.path.isdir(cand): continue',
      '    mt = 0.0',
      '    for fn in ("transcript_full.jsonl", "transcript.jsonl"):',
      '      tp = os.path.join(cand, ".system_generated", "logs", fn)',
      '      if os.path.exists(tp):',
      '        try: mt = max(mt, os.path.getmtime(tp))',
      '        except Exception: pass',
      '    if best_d is None or mt > best_m: best_d, best_m = cand, mt',
      '  return best_d or os.path.join(base_dirs[0], "brain", cid)',
      'cons = []',
      'for p in db_paths:',
      '  if not os.path.exists(p): continue',
      '  try: cons.append(sqlite3.connect(f"file:{p}?mode=ro", uri=True, timeout=1.5))',
      '  except Exception: pass',
      'def parse_ts(raw):',
      '  if not raw or str(raw).startswith("0001-01-01"): return 0.0',
      '  s = re.sub(r"\\.(\\d{6})\\d+", r".\\1", str(raw).strip().replace(" ", "T").replace("Z", "+00:00"))',
      '  try: return datetime.datetime.fromisoformat(s).timestamp()',
      '  except Exception: return 0.0',
      'def query_summary(cid):',
      '  best, best_ts, best_sc = None, -1.0, -1',
      '  for con in cons:',
      '    try:',
      '      row = con.execute("SELECT title,preview,status,not_fully_idle,step_count,last_modified_time,last_user_input_time FROM conversation_summaries WHERE conversation_id=?", (cid,)).fetchone()',
      '      if not row: continue',
      '      ts = parse_ts(row[5])',
      '      sc = 3 if row[2] == "CASCADE_RUN_STATUS_RUNNING" else (2 if row[3] else (1 if row[2] else 0))',
      '      row_zero_run = (row[2] == "CASCADE_RUN_STATUS_RUNNING" and ts == 0.0)',
      '      best_zero_run = (best is not None and best[2] == "CASCADE_RUN_STATUS_RUNNING" and best_ts == 0.0)',
      '      same_step = best is not None and row[4] == best[4] and sc > best_sc and abs(ts - best_ts) <= 5.0',
      '      take = (best is None) or (row_zero_run and not best_zero_run and (best[2] != "CASCADE_RUN_STATUS_RUNNING" or row[4] >= best[4])) or ((not best_zero_run) and (ts > best_ts + 2.0 or (abs(ts - best_ts) <= 2.0 and sc > best_sc) or same_step)) or (best_zero_run and row[2] == "CASCADE_RUN_STATUS_RUNNING" and (ts > 0.0 or row[4] > best[4]))',
      '      if take:',
      '        best, best_ts, best_sc = row, ts, sc',
      '    except Exception: pass',
      '  return best',
      'SWARM_TOOLS = {"swarm", "swarm_wait", "post_message", "read_board"}',
      'SWARM_NON_DISPATCH_ACTIONS = {"status", "models", "kill", "title"}',
      'WORK_DISPATCH_TOOLS = {"invoke_subagent", "run_workflow", "schedule", "start_feishu_goal", "send_message"}',
      'DONE_RE = re.compile(r"^(?:@all\\s+)?\\[done\\](?:\\s|$)", re.I)',
      'SYS_ONLY_RE = re.compile(r"<SYSTEM_MESSAGE>|<CONTEXT_SUMMARY>|^The following is a <SYSTEM_MESSAGE>|^\\[Message\\]\\s+timestamp=|^\\[board\\]\\s+", re.I)',
      'BG_TID_RE = re.compile(r"Tool is running as a background task with task id:\\s*([^\\s\\r\\n]+)", re.I)',
      'BG_SCHED_RE = re.compile(r"Task Description:\\s*(?:Timer|Cron)\\b", re.I)',
      'SCHED_CANCEL_RE = re.compile(r"\\b(?:Wait|Timer|Cron|Schedule)\\s+cancel(?:led|ed)\\b|\\bhas already finished\\b", re.I)',
      'WAIT_CANCEL_TID_RE = re.compile(r"\\bWait cancel(?:led|ed)\\s*\\(\\s*task\\s+([^\\s)]+)\\s+has already finished", re.I)',
      'SENDER_RE = re.compile(r"\\bsender=([^\\s\\]]+)", re.I)',
      'TASK_FIN_RE = re.compile(r"\\bcontent=Task id\\s+\\"[^\\"]+\\"\\s+finished with result:", re.I)',
      'TASK_FIN_TID_RE = re.compile(r"\\bcontent=Task id\\s+\\"([^\\"]+)\\"\\s+finished with result:", re.I)',
      'def load_tail_ents(tp, max_bytes=524288):',
      '  sz = os.path.getsize(tp)',
      '  with open(tp, "rb") as f:',
      '    if sz > max_bytes: f.seek(sz - max_bytes)',
      '    raw = f.read().decode("utf-8", "ignore")',
      '  if sz > max_bytes and "\\n" in raw: raw = raw.split("\\n", 1)[1]',
      '  ents = []',
      '  for ln in raw.splitlines():',
      '    ln = ln.strip()',
      '    if ln.startswith("{"):',
      '      try: ents.append(json.loads(ln))',
      '      except Exception: pass',
      '  return ents',
      'def scan_schedules(ents):',
      '  tracked = []',
      '  for i, e in enumerate(ents):',
      '    if e.get("type") == "PLANNER_RESPONSE" and isinstance(e.get("tool_calls"), list):',
      '      tcs = e.get("tool_calls") or []',
      '      only_sched = (len(tcs) == 1 and isinstance(tcs[0], dict) and tcs[0].get("name") == "schedule")',
      '      for tc in tcs:',
      '        if not isinstance(tc, dict): continue',
      '        nm = tc.get("name")',
      '        args = tc.get("args") or tc.get("arguments") or {}',
      '        if isinstance(args, str):',
      '          try: args = json.loads(args)',
      '          except Exception: args = {}',
      '        if not isinstance(args, dict): continue',
      '        if nm == "schedule":',
      '          tid = None',
      '          started_active = True',
      '          for j in range(i + 1, min(len(ents), i + 9)):',
      '            ne = ents[j]',
      '            if ne.get("type") in ("PLANNER_RESPONSE", "USER_INPUT", "SYSTEM_MESSAGE"): break',
      '            if ne.get("type") == "GENERIC":',
      '              nc = ne.get("content") if isinstance(ne.get("content"), str) else ""',
      '              m = BG_TID_RE.search(nc)',
      '              if m and (only_sched or BG_SCHED_RE.search(nc)):',
      '                tid = m.group(1).strip()',
      '                break',
      '              if nc and SCHED_CANCEL_RE.search(nc) and not m:',
      '                started_active = False',
      '                break',
      '              if only_sched and (str(ne.get("status") or "").upper() == "ERROR" or (isinstance(ne.get("exit_code"), int) and ne.get("exit_code") != 0)):',
      '                started_active = False',
      '                break',
      '          cron = unquote_str(args.get("CronExpression")) or None',
      '          dur = args.get("DurationSeconds")',
      '          mi_raw = args.get("MaxIterations")',
      '          try: mi = int(float(unquote_str(str(mi_raw)))) if mi_raw is not None else None',
      '          except Exception: mi = None',
      '          if mi is not None and mi <= 0: mi = None',
      '          is_daemon = (args.get("IsDaemon") is True) or (str(args.get("IsDaemon")).lower() == "true")',
      '          tcond = unquote_str(args.get("TimerCondition")) or None',
      '          if cron or dur is not None:',
      '            tracked.append({"dur": dur, "cron": cron, "prompt": unquote_str(str(args.get("Prompt") or ""))[:120], "createdAt": e.get("created_at"), "lastFiredAt": None, "isDaemon": is_daemon, "maxIter": mi, "fires": 0, "tid": tid, "tcond": None if cron else tcond, "idx": i, "active": started_active})',
      '        elif nm == "manage_task":',
      '          act = unquote_str(args.get("Action") or args.get("action") or "").lower()',
      '          if act == "kill":',
      '            ktid = unquote_str(args.get("TaskId") or args.get("taskId") or "") or None',
      '            for sc in tracked:',
      '              if not sc["active"] or i <= sc["idx"]: continue',
      '              if sc["tid"] and ktid:',
      '                if sc["tid"] == ktid: sc["active"] = False',
      '              else:',
      '                sc["active"] = False',
      '    elif e.get("type") == "SYSTEM_MESSAGE":',
      '      ct = e.get("content") if isinstance(e.get("content"), str) else ""',
      '      if "[board]" in ct: continue',
      '      is_tfin = bool(TASK_FIN_RE.search(ct))',
      '      sm = SENDER_RE.search(ct)',
      '      sid = sm.group(1).strip() if sm else None',
      '      for sc in tracked:',
      '        if not sc["active"] or i <= sc["idx"]: continue',
      '        tc_val = (sc.get("tcond") or "").strip()',
      '        tc_low = tc_val.lower()',
      '        cond_hit = (not sc["cron"]) and bool(tc_val) and tc_low != "never" and (tc_low == "any" or (sid is not None and tc_val == sid))',
      '        if is_tfin:',
      '          if cond_hit: sc["active"] = False',
      '          continue',
      '        if cond_hit:',
      '          sc["active"] = False',
      '          continue',
      '        if sc["tid"] and sid and sc["tid"] != sid: continue',
      '        if not sc["cron"]:',
      '          sc["active"] = False',
      '        else:',
      '          sc["fires"] += 1',
      '          sc["lastFiredAt"] = e.get("created_at")',
      '          if sc["maxIter"] is not None and sc["fires"] >= sc["maxIter"]: sc["active"] = False',
      '  for sc in reversed(tracked):',
      '    if sc["active"]: return sc',
      '  return None',
      'def unquote_str(v):',
      '  if not isinstance(v, str): return ""',
      '  s = v.strip()',
      '  if len(s) >= 2 and s[0] == \'"\' and s[-1] == \'"\':',
      '    try:',
      '      p = json.loads(s)',
      '      if isinstance(p, str): return p.strip()',
      '    except Exception: pass',
      '  return s',
      'def clean_line(s, mx=180):',
      '  s = re.sub(r"</?USER_REQUEST>", "", s, flags=re.I)',
      '  s = re.sub(r"\\s+", " ", s).strip()',
      '  if not s: return None',
      '  return s if len(s) <= mx else s[:mx-1].rstrip() + "…"',
      'def extract_user_prompt(raw):',
      '  if isinstance(raw, list):',
      '    raw = "\\n".join(str(b.get("text") or "").strip() for b in raw if isinstance(b, dict) and b.get("type") != "tool_result" and isinstance(b.get("text"), str))',
      '  if not isinstance(raw, str): return None',
      '  t = raw.strip()',
      '  if not t: return None',
      '  ms = re.findall(r"<USER_REQUEST>([\\s\\S]*?)</USER_REQUEST>", t, re.I)',
      '  if ms: return clean_line(ms[-1], 180)',
      '  if SYS_ONLY_RE.search(t): return None',
      '  t = re.sub(r"<ADDITIONAL_METADATA>[\\s\\S]*?</ADDITIONAL_METADATA>", "", t, flags=re.I)',
      '  t = re.sub(r"<EPHEMERAL_MESSAGE>[\\s\\S]*?</EPHEMERAL_MESSAGE>", "", t, flags=re.I)',
      '  return clean_line(t, 180)',
      'def is_user_cand(e):',
      '  tp = str(e.get("type") or "").upper()',
      '  src = str(e.get("source") or "").upper()',
      '  if tp == "SYSTEM_MESSAGE" or src == "SYSTEM": return False',
      '  return tp in ("USER_INPUT", "USER") or src in ("USER", "USER_EXPLICIT")',
      'def extract_asst_text(e):',
      '  tp = str(e.get("type") or "").upper()',
      '  src = str(e.get("source") or "").upper()',
      '  if not (tp in ("PLANNER_RESPONSE", "ASSISTANT", "ASSISTANT_RESPONSE") or (not tp and src == "ASSISTANT")): return ""',
      '  c = e.get("content")',
      '  if isinstance(c, list):',
      '    c = "\\n\\n".join(str(b.get("text") or "").strip() for b in c if isinstance(b, dict) and b.get("type") not in ("thinking", "thought", "tool_use") and isinstance(b.get("text"), str))',
      '  if not isinstance(c, str): return ""',
      '  return re.sub(r"<thought>[\\s\\S]*?</thought>", "", c, flags=re.I).strip()',
      'out = {}',
      'try:',
      '  for cid in ids:',
      '    s = query_summary(cid)',
      '    item = {"title": s[0] if s else None, "status": s[2] if s else "", "notFullyIdle": bool(s[3]) if s else False, "stepCount": int(s[4]) if s else 0, "lastModified": s[5] if s else None, "lastUserInput": s[6] if s else None, "steps": [], "isGoal": False, "goalTitle": None, "schedule": None, "hasRunningBg": False, "dispatchedWorkInCurrentTurn": False, "hasCleanFinalReply": False, "swarmConcluded": False, "latestReply": None, "latestPrompt": None, "latestPromptAt": None, "hasReplyForLatestPrompt": False, "latestTool": None, "latestThought": None, "swarm": None}',
      '    has_swarm_turn = False',
      '    bdir = find_bdir(cid)',
      '    full_tp = os.path.join(bdir, ".system_generated", "logs", "transcript_full.jsonl")',
      '    compact_tp = os.path.join(bdir, ".system_generated", "logs", "transcript.jsonl")',
      '    primary_tp = full_tp if os.path.exists(full_tp) and os.path.getsize(full_tp) > 0 else (compact_tp if os.path.exists(compact_tp) else None)',
      '    if primary_tp:',
      '      try:',
      '        ents = load_tail_ents(primary_tp, 524288)',
      '        ridx = -1',
      '        for i in range(len(ents)-1, -1, -1):',
      '          txt = extract_asst_text(ents[i])',
      '          if txt:',
      '            ridx = i',
      '            item["latestReply"] = {"text": txt[:16000], "createdAt": ents[i].get("created_at")}',
      '            break',
      '        uidx = -1',
      '        for i in range(len(ents)-1, -1, -1):',
      '          if is_user_cand(ents[i]):',
      '            pr = extract_user_prompt(ents[i].get("content"))',
      '            if not pr: continue',
      '            uidx = i',
      '            item["latestPrompt"] = pr',
      '            item["latestPromptAt"] = ents[i].get("created_at")',
      '            raw_c = ents[i].get("content") if isinstance(ents[i].get("content"), str) else ""',
      '            if re.search(r"(?:^|\\s)/swarm\\b", raw_c, re.I): has_swarm_turn = True',
      '            if re.search(r"(?:^|\\s)/goal\\b|<GOAL", raw_c, re.I):',
      '              item["isGoal"] = True',
      '              body = re.sub(r"^/goal\\b\\s*", "", pr, flags=re.I).strip()',
      '              item["goalTitle"] = body[:72] if body else None',
      '            break',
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
      '                compact = {}',
      '                if isinstance(targs, dict):',
      '                  for k, v in list(targs.items())[:12]:',
      '                    if isinstance(v, str): compact[k] = v[:240]',
      '                    elif isinstance(v, (int, float, bool)): compact[k] = v',
      '                    elif k == "questions" and isinstance(v, list) and v and isinstance(v[0], dict): compact["question"] = str(v[0].get("question") or "")[:180]',
      '                item["latestTool"] = {"name": str(tc["name"]), "args": compact}',
      '                break',
      '          if item["latestThought"] is None:',
      '            th = e.get("thinking") or e.get("thought")',
      '            if isinstance(th, str) and th.strip(): item["latestThought"] = th.strip()[:200]',
      '          if item["latestTool"] is not None: break',
      '        sched_rec = scan_schedules(ents)',
      '        if primary_tp == full_tp and os.path.exists(compact_tp) and (uidx < 0 or sched_rec is None):',
      '          try:',
      '            cents = load_tail_ents(compact_tp, 524288)',
      '            if uidx < 0:',
      '              for i in range(len(cents)-1, -1, -1):',
      '                if is_user_cand(cents[i]):',
      '                  pr = extract_user_prompt(cents[i].get("content"))',
      '                  if not pr: continue',
      '                  item["latestPrompt"] = pr',
      '                  item["latestPromptAt"] = cents[i].get("created_at")',
      '                  raw_c = cents[i].get("content") if isinstance(cents[i].get("content"), str) else ""',
      '                  if re.search(r"(?:^|\\s)/swarm\\b", raw_c, re.I): has_swarm_turn = True',
      '                  if re.search(r"(?:^|\\s)/goal\\b|<GOAL", raw_c, re.I):',
      '                    item["isGoal"] = True',
      '                    body = re.sub(r"^/goal\\b\\s*", "", pr, flags=re.I).strip()',
      '                    item["goalTitle"] = body[:72] if body else None',
      '                  break',
      '            if sched_rec is None:',
      '              sched_rec = scan_schedules(cents)',
      '          except Exception: pass',
      '        if sched_rec:',
      '          item["schedule"] = {"dur": sched_rec["dur"], "cron": sched_rec["cron"], "prompt": sched_rec["prompt"], "createdAt": sched_rec["createdAt"], "lastFiredAt": sched_rec.get("lastFiredAt"), "isDaemon": sched_rec["isDaemon"]}',
      '        scan_start = max(0, uidx if uidx >= 0 else len(ents)-80)',
      '        for idx in range(scan_start, len(ents)):',
      '          e = ents[idx]',
      '          etp = str(e.get("type") or "").upper()',
      '          esrc = str(e.get("source") or "").upper()',
      '          if (etp in ("PLANNER_RESPONSE", "ASSISTANT", "ASSISTANT_RESPONSE") or (not etp and esrc == "ASSISTANT")) and isinstance(e.get("tool_calls"), list):',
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
      '                  pm_txt = unquote_str((args.get("text") or args.get("Text")) if isinstance(args, dict) else "")',
      '                  if DONE_RE.match(pm_txt):',
      '                    item["dispatchedWorkInCurrentTurn"] = False',
      '                  else:',
      '                    item["dispatchedWorkInCurrentTurn"] = True',
      '                elif nm_low in WORK_DISPATCH_TOOLS:',
      '                  item["dispatchedWorkInCurrentTurn"] = True',
      '                elif nm_low == "swarm":',
      '                  act = unquote_str((args.get("action") or args.get("Action")) if isinstance(args, dict) else "").lower()',
      '                  if act not in SWARM_NON_DISPATCH_ACTIONS:',
      '                    item["dispatchedWorkInCurrentTurn"] = True',
      '                elif nm_low == "update_steps" and isinstance(args, dict) and "steps" in args:',
      '                  st_chk = args["steps"]',
      '                  if isinstance(st_chk, str):',
      '                    try: st_chk = json.loads(st_chk)',
      '                    except Exception: st_chk = []',
      '                  if isinstance(st_chk, list) and any(isinstance(x, dict) and str(x.get("title") or "").strip() and str(x.get("status") or "pending").strip().lower() in ("in_progress", "pending") for x in st_chk):',
      '                    item["dispatchedWorkInCurrentTurn"] = True',
      '              if e.get("type") != "PLANNER_RESPONSE": continue',
      '              if nm in SWARM_TOOLS: has_swarm_turn = True',
      '              if nm == "update_steps" and isinstance(args, dict) and "steps" in args:',
      '                st = args["steps"]',
      '                if isinstance(st, str):',
      '                  try: st = json.loads(st)',
      '                  except Exception: st = []',
      '                if isinstance(st, list) and st: item["steps"] = st',
      '          elif e.get("type") == "SYSTEM_MESSAGE":',
      '            if isinstance(e.get("content"), str) and "[board]" in e["content"]: has_swarm_turn = True',
      '        bg_start = max(scan_start, len(ents)-12)',
      '        anon_start = max(scan_start, len(ents)-5)',
      '        bg_tids = set()',
      '        anon_bg = False',
      '        for idx in range(bg_start, len(ents)):',
      '          e = ents[idx]',
      '          ct = e.get("content") if isinstance(e.get("content"), str) else ""',
      '          if e.get("type") == "GENERIC":',
      '            if str(e.get("status","")).upper() == "RUNNING":',
      '              if BG_SCHED_RE.search(ct): continue',
      '              bm = BG_TID_RE.search(ct)',
      '              if bm: bg_tids.add(bm.group(1).strip())',
      '              elif idx >= anon_start: anon_bg = True',
      '            elif ct:',
      '              wm = WAIT_CANCEL_TID_RE.search(ct)',
      '              if wm: bg_tids.discard(wm.group(1).strip())',
      '          elif e.get("type") == "SYSTEM_MESSAGE" and "[board]" not in ct:',
      '            fm = TASK_FIN_TID_RE.search(ct)',
      '            if fm: bg_tids.discard(fm.group(1).strip())',
      '            sm = SENDER_RE.search(ct)',
      '            if sm: bg_tids.discard(sm.group(1).strip())',
      '            if anon_bg: anon_bg = False',
      '          elif isinstance(e.get("tool_calls"), list):',
      '            for tc in (e.get("tool_calls") or []):',
      '              if not isinstance(tc, dict) or tc.get("name") != "manage_task": continue',
      '              ta = tc.get("args") or tc.get("arguments") or {}',
      '              if isinstance(ta, str):',
      '                try: ta = json.loads(ta)',
      '                except Exception: ta = {}',
      '              if isinstance(ta, dict) and unquote_str(ta.get("Action") or ta.get("action") or "").lower() == "kill":',
      '                kt = unquote_str(ta.get("TaskId") or ta.get("taskId") or "")',
      '                if kt: bg_tids.discard(kt)',
      '                else: bg_tids.clear(); anon_bg = False',
      '        item["hasRunningBg"] = bool(bg_tids) or anon_bg',
      '        if item["hasReplyForLatestPrompt"] and ridx >= 0 and not item["hasRunningBg"]:',
      '          rentry = ents[ridx]',
      '          r_has_tc = isinstance(rentry.get("tool_calls"), list) and len(rentry["tool_calls"]) > 0',
      '          post_busy = any((isinstance(te.get("tool_calls"), list) and len(te["tool_calls"]) > 0) or (te.get("type") == "GENERIC" and str(te.get("status","")).upper() == "RUNNING") for te in ents[ridx+1:])',
      '          item["hasCleanFinalReply"] = (not r_has_tc) and (not post_busy)',
      '      except Exception: pass',
      '    mp = os.path.join(bdir, ".system_generated", "swarm", "members.json")',
      '    if os.path.exists(mp):',
      '      try:',
      '        mj = json.load(open(mp))',
      '        title = (mj.get("title") or "").strip()',
      '        pp = os.path.join(bdir, ".system_generated", "swarm", "plan.json")',
      '        if os.path.exists(pp):',
      '          try:',
      '            pt = ((json.load(open(pp)).get("goal") or {}).get("title") or "").strip()',
      '            if pt: title = pt',
      '          except Exception: pass',
      '        ms = [(k, v) for k, v in (mj.get("members") or {}).items() if v.get("role") != "coordinator" and k != "coordinator"]',
      '        live = [(k, v) for k, v in ms if not v.get("killed") and str(v.get("phase","")).upper() != "KILLED"]',
      '        live_nm = [(k, v) for k, v in live if k != "monitor"]',
      '        killed_nm = sum(1 for k, v in ms if k != "monitor" and (v.get("killed") or str(v.get("phase","")).upper() == "KILLED"))',
        '        db_checked = working_all = working_nm = wm_working_nm = 0',
        '        latest_w_ts = 0.0',
        '        for k, v in live:',
        '          if k != "monitor" and str(v.get("wake_mode") or "").strip().lower() == "working":',
        '            wm_working_nm += 1',
        '          wcid = str(v.get("conversation_id") or "").strip()',
        '          if not wcid: continue',
        '          ws = query_summary(wcid)',
        '          if ws:',
        '            if k != "monitor":',
        '              db_checked += 1',
        '              wts = parse_ts(ws[5])',
        '              if wts > latest_w_ts: latest_w_ts = wts',
        '            if ws[2] == "CASCADE_RUN_STATUS_RUNNING" or bool(ws[3]):',
        '              working_all += 1',
        '              if k != "monitor": working_nm += 1',
        '        bp = os.path.join(bdir, ".system_generated", "swarm", "board.jsonl")',
        '        bmt, post_cnt, concluded = None, 0, False',
        '        if os.path.exists(bp):',
        '          try:',
        '            bmt = os.path.getmtime(bp)',
        '            blines = [l for l in open(bp, encoding="utf-8", errors="ignore") if l.strip()]',
        '            post_cnt = len(blines)',
        '            rec = []',
        '            for l in blines[-32:]:',
        '              try: rec.append(json.loads(l))',
        '              except Exception: pass',
        '            cidx = -1',
        '            for i in range(len(rec)-1, -1, -1):',
        '              if rec[i].get("agent") == "coordinator":',
        '                cidx = i',
        '                if rec[i].get("kind") != "brief" and DONE_RE.match(str(rec[i].get("text") or "").strip()): concluded = True',
        '                break',
        '            if concluded and cidx >= 0:',
        '              for r in rec[cidx+1:]:',
        '                if r.get("kind") == "brief": concluded = False; break',
        '          except Exception: pass',
        '        engaged = item["notFullyIdle"] or (item["status"] == "CASCADE_RUN_STATUS_RUNNING" and has_swarm_turn)',
        '        now_t = time.time()',
        '        sact = False',
        '        if len(live_nm) > 0 and not concluded:',
        '          wm_act = (wm_working_nm > 0) and engaged',
        '          handoff_recent = ((bmt is not None and (now_t - bmt) <= 600) or (latest_w_ts > 0 and (now_t - latest_w_ts) <= 180))',
        '          if db_checked > 0:',
        '            sact = (working_nm > 0) or wm_act or (engaged and handoff_recent)',
        '          else:',
        '            sact = wm_act or (bmt is not None and (now_t - bmt) <= 900 and engaged)',
        '          if sact:',
        '            eff_w = max(working_all, wm_working_nm)',
        '            item["swarm"] = {"title": title or "Swarm", "activeWorkers": eff_w if eff_w > 0 else len(live_nm), "totalWorkers": len(live) if len(live) > 0 else len(ms), "postCount": post_cnt}',
        '        all_nm_killed = (killed_nm > 0 and len(live_nm) == 0)',
        '        item["swarmConcluded"] = bool((concluded or all_nm_killed) and not sact)',
      '      except Exception: pass',
      '    out[cid] = item',
      'finally:',
      '  for con in cons:',
      '    try: con.close()',
      '    except Exception: pass',
      'print(json.dumps({"items": out, "pidMap": pid_map, "pidVariantMap": pid_var_map}, ensure_ascii=False))',
    ].join('\n');

    const pyArgs = [...validIds, ...validPids.map((p) => `pid:${p}`)];
    const cmd = `python3 -c ${shellQuote(pyScript)} ${pyArgs.map(shellQuote).join(' ')}`;
    try {
      const stdout = await this.execRemote(cmd, 8000);
      const envelope = JSON.parse(stdout) as {
        items?: Record<string, {
          title?: string | null;
          status?: string;
          notFullyIdle?: boolean;
          stepCount?: number;
          lastModified?: string | null;
          lastUserInput?: string | null;
          steps?: Array<{ title?: string; status?: string }>;
          isGoal?: boolean;
          goalTitle?: string | null;
          schedule?: { dur?: unknown; cron?: unknown; prompt?: string; createdAt?: string; lastFiredAt?: string | null; isDaemon?: boolean } | null;
          hasRunningBg?: boolean;
          dispatchedWorkInCurrentTurn?: boolean;
          hasCleanFinalReply?: boolean;
          swarmConcluded?: boolean;
          latestReply?: { text?: string; createdAt?: string } | null;
          latestPrompt?: string | null;
          latestPromptAt?: string | null;
          hasReplyForLatestPrompt?: boolean;
          latestTool?: { name?: string; args?: Record<string, unknown> } | null;
          latestThought?: string | null;
          swarm?: { title?: string; activeWorkers?: number; totalWorkers?: number; postCount?: number } | null;
        }>;
        pidMap?: Record<string, string>;
        pidVariantMap?: Record<string, string>;
      };
      const parsed = envelope.items ?? {};
      const pidToConvId = new Map<number, string>();
      for (const [k, v] of Object.entries(envelope.pidMap ?? {})) {
        const num = Number.parseInt(k, 10);
        if (Number.isFinite(num) && num > 0 && typeof v === 'string' && v.trim()) {
          pidToConvId.set(num, v.trim().toLowerCase());
        }
      }
      const pidToVariant = new Map<number, string>();
      for (const [k, v] of Object.entries(envelope.pidVariantMap ?? {})) {
        const num = Number.parseInt(k, 10);
        const norm = typeof v === 'string' ? normalizeAgyVariantName(v) : null;
        if (Number.isFinite(num) && num > 0 && norm) {
          pidToVariant.set(num, norm);
        }
      }

      const map = new Map<string, NativeEnrichmentSignal>();
      for (const [cid, rec] of Object.entries(parsed)) {
        const isRunning = rec.status === 'CASCADE_RUN_STATUS_RUNNING';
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
        if (rec.schedule) {
          const cron =
            typeof rec.schedule.cron === 'string' && rec.schedule.cron.trim()
              ? rec.schedule.cron.replace(/^"|"$/g, '').trim()
              : null;
          const durNum = Number.parseFloat(String(rec.schedule.dur ?? '').replace(/^"|"$/g, ''));
          const createdAtMs = parseAgyTimestamp(rec.schedule.createdAt);
          const lastFiredAtMs = parseAgyTimestamp(rec.schedule.lastFiredAt);
          if (cron) {
            const expectedIntervalMs = estimateCronMaxIntervalMs(cron);
            const lastCronActivityMs = Math.max(lastFiredAtMs ?? 0, createdAtMs ?? 0);
            const cronElapsedMs =
              lastCronActivityMs > 0 ? Math.max(0, now - lastCronActivityMs) : 0;
            const cronHardStale =
              lastCronActivityMs > 0 &&
              cronElapsedMs > Math.max(expectedIntervalMs * 3 + 60 * 60_000, 6 * 60 * 60_000);
            const daemonWindowAlive =
              lastCronActivityMs > 0 &&
              cronElapsedMs <= Math.max(expectedIntervalMs * 1.5 + 15 * 60_000, 30 * 60_000);
            const noSummaryWindowAlive =
              !hasSummaryStatus &&
              lastCronActivityMs > 0 &&
              cronElapsedMs <= Math.max(expectedIntervalMs + 15 * 60_000, 30 * 60_000);
            if (
              !cronHardStale &&
              (Boolean(rec.notFullyIdle) ||
                (Boolean(rec.schedule.isDaemon) && daemonWindowAlive) ||
                noSummaryWindowAlive)
            ) {
              scheduleInfo = {
                kind: 'cron',
                intervalText: `Cron ${cron}`,
                prompt: rec.schedule.prompt ?? null,
                nextWakeAt: null,
              };
            }
          } else if (Number.isFinite(durNum) && durNum > 0) {
            const timerNotExpired =
              createdAtMs !== null && createdAtMs + durNum * 1000 + 45_000 > now;
            const timerHardExpired =
              createdAtMs !== null && now > createdAtMs + durNum * 1000 + 120_000;
            const recentlyCreatedTimer = createdAtMs !== null && now - createdAtMs <= 30_000;
            const timerActive =
              !timerHardExpired &&
              (Boolean(rec.notFullyIdle) ||
                (timerNotExpired && (!hasSummaryStatus || recentlyCreatedTimer)));
            if (timerActive) {
              const intervalText =
                durNum < 60
                  ? `每 ${Math.round(durNum)}s`
                  : durNum < 3600
                    ? `每 ${Math.round(durNum / 60)} 分钟`
                    : `每 ${(durNum / 3600).toFixed(1).replace(/\.0$/, '')} 小时`;
              scheduleInfo = {
                kind: 'timer',
                intervalText,
                prompt: rec.schedule.prompt ?? null,
                nextWakeAt: createdAtMs !== null ? createdAtMs + durNum * 1000 : null,
              };
            }
          }
        }

        const swarmActive = Boolean(rec.swarm && (rec.swarm.activeWorkers ?? 0) > 0);
        const lastModifiedMs = parseAgyTimestamp(rec.lastModified);
        const transcriptPromptMs = parseAgyTimestamp(rec.latestPromptAt);
        const dbUserInputMs = parseAgyTimestamp(rec.lastUserInput);
        const lastPromptAtMs =
          transcriptPromptMs !== null && dbUserInputMs !== null
            ? Math.abs(dbUserInputMs - transcriptPromptMs) <= 2000
              ? dbUserInputMs
              : transcriptPromptMs
            : transcriptPromptMs ?? dbUserInputMs;
        const isFresh = lastModifiedMs !== null && now - lastModifiedMs <= 60 * 60 * 1000;
        const allowNotFullyIdleFallback = !rec.swarmConcluded && !rec.hasCleanFinalReply;
        const isMonitoring =
          !isRunning &&
          (Boolean(scheduleInfo) ||
            swarmActive ||
            Boolean(rec.notFullyIdle && rec.hasRunningBg && isFresh) ||
            Boolean(rec.notFullyIdle && allowNotFullyIdleFallback && isFresh) ||
            Boolean(rec.isGoal && hasUnfinished && !hasSummaryStatus && isFresh && !rec.hasCleanFinalReply));

        let goalProgress: GoalProgress | null = null;
        if (isMonitoring || (isRunning && (rec.isGoal || totalSteps > 0 || swarmActive)) || (totalSteps > 0 && (rec.isGoal || isFresh))) {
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
            ? totalSteps > 0 ? `已完成 ${doneSteps}/${totalSteps} 步` : '已完成'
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

        let latestReply: LatestReplySummary | null = null;
        if (rec.latestReply?.text) {
          const capMs = rec.latestReply.createdAt ? Date.parse(rec.latestReply.createdAt) : NaN;
          latestReply = {
            format: 'markdown',
            preview: buildCompactPreview(rec.latestReply.text, 3, 240),
            fullText: rec.latestReply.text,
            capturedAt: Number.isFinite(capMs) ? capMs : lastModifiedMs ?? now,
          };
        }

        const latestPrompt = typeof rec.latestPrompt === 'string' && rec.latestPrompt.trim() ? rec.latestPrompt.trim() : null;
        const hasReplyForLatestPrompt =
          typeof rec.hasReplyForLatestPrompt === 'boolean'
            ? rec.hasReplyForLatestPrompt
            : latestReply !== null;

        const toolProgress =
          rec.latestTool?.name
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

        let currentProgress: string | null = null;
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
          } else if (rec.hasRunningBg && rec.notFullyIdle && isFresh) {
            currentProgress = '后台任务执行中...';
          } else if (isRunning) {
            currentProgress = '正在思考并处理中...';
          } else if (isMonitoring) {
            currentProgress = goalProgress?.phaseLabel ?? '持续监督中...';
          }
        }

        map.set(cid, {
          conversationTitle: rec.title?.trim() || null,
          status: rec.status || null,
          stepCount: rec.stepCount ?? 0,
          isRunning,
          isMonitoring,
          latestReply,
          latestPrompt,
          hasReplyForLatestPrompt,
          dispatchedWorkInCurrentTurn: Boolean(rec.dispatchedWorkInCurrentTurn),
          swarmConcluded: Boolean(rec.swarmConcluded),
          currentProgress,
          goalProgress,
          lastModifiedMs,
          lastPromptAtMs,
          source: 'hybrid',
        });
      }

      const result: RemoteAgyEnrichmentResult = { byConvId: map, pidToConvId, pidToVariant };
      this.remoteEnrichCache = { fetchedAt: now, key: cacheKey, data: result };
      return result;
    } catch {
      const empty: RemoteAgyEnrichmentResult = {
        byConvId: new Map(),
        pidToConvId: new Map(),
        pidToVariant: new Map(),
      };
      this.remoteEnrichCache = { fetchedAt: now, key: cacheKey, data: empty };
      return empty;
    }
  }

  private remoteCodexCache: {
    fetchedAt: number;
    key: string;
    data: Map<string, NativeEnrichmentSignal>;
  } = {
    fetchedAt: 0,
    key: '',
    data: new Map(),
  };

  /**
   * Batched remote Codex enrichment over the existing SSH ControlMaster.
   * Resolves each remote Codex pane's exact thread via ~/.codex/state*.sqlite (by thread name + cwd)
   * and parses the rollout JSONL tail for the real Markdown reply, latest prompt, and true message timestamp.
   */
  public async enrichRemoteCodex(
    panes: Array<{ paneId: string; cwd: string; title: string }>
  ): Promise<Map<string, NativeEnrichmentSignal>> {
    const valid = panes.filter((p) => /^%\d+$/.test(p.paneId)).slice(0, 24);
    if (valid.length === 0) return new Map();

    const now = Date.now();
    const cacheKey = valid.map((p) => `${p.paneId}:${p.cwd}:${p.title}`).join('|');
    if (this.remoteCodexCache.key === cacheKey && now - this.remoteCodexCache.fetchedAt < 5000) {
      return this.remoteCodexCache.data;
    }

    const pyScript = [
      'import datetime, glob, json, os, re, sqlite3, sys',
      'req = json.loads(sys.argv[1])',
      'home = os.path.expanduser("~")',
      'dbs = sorted(glob.glob(os.path.join(home, ".codex", "state*.sqlite")))',
      'con = None',
      'if dbs:',
      '  try: con = sqlite3.connect(f"file:{dbs[-1]}?mode=ro", uri=True, timeout=1.5)',
      '  except Exception: con = None',
      'SYS_RE = re.compile(r"<SYSTEM_MESSAGE>|<CONTEXT_SUMMARY>|<environment_context>|<INSTRUCTIONS>|^#\\s*AGENTS\\.md\\s+instructions|^The following is a <SYSTEM_MESSAGE>", re.I)',
      'def parse_ts_ms(raw):',
      '  if not raw: return 0',
      '  s = re.sub(r"\\.(\\d{6})\\d+", r".\\1", str(raw).strip().replace(" ", "T").replace("Z", "+00:00"))',
      '  try: return int(datetime.datetime.fromisoformat(s).timestamp() * 1000)',
      '  except Exception: return 0',
      'def clean_prompt(raw):',
      '  if not isinstance(raw, str): return None',
      '  t = raw.strip()',
      '  if not t or SYS_RE.search(t): return None',
      '  t = re.sub(r"\\s+", " ", t).strip()',
      '  return t if len(t) <= 180 else t[:179].rstrip() + "…"',
      'def find_rollout(tname, ncwd):',
      '  if con is not None:',
      '    queries = []',
      '    if tname and tname.lower() != "codex":',
      '      if ncwd: queries.append(("SELECT name, rollout_path FROM threads WHERE name=? AND cwd=? ORDER BY updated_at DESC LIMIT 1", (tname, ncwd)))',
      '      queries.append(("SELECT name, rollout_path FROM threads WHERE name=? ORDER BY updated_at DESC LIMIT 1", (tname,)))',
      '    elif ncwd:',
      '      queries.append(("SELECT name, rollout_path FROM threads WHERE cwd=? ORDER BY updated_at DESC LIMIT 1", (ncwd,)))',
      '    for sql, params in queries:',
      '      try:',
      '        row = con.execute(sql, params).fetchone()',
      '        if row and row[1] and os.path.exists(row[1]): return (row[0], row[1])',
      '      except Exception: pass',
      '  return (None, None)',
      'out = {}',
      'try:',
      '  for p in req:',
      '    pid = p.get("paneId")',
      '    title = (p.get("title") or "").strip()',
      '    tname = title.split(" | ")[0].strip() if " | " in title else title',
      '    raw_cwd = (p.get("cwd") or "").strip()',
      '    ncwd = ""',
      '    if raw_cwd:',
      '      exp = os.path.expanduser(raw_cwd)',
      '      ncwd = os.path.realpath(exp) if os.path.exists(exp) else exp.rstrip("/")',
      '    rname, rpath = find_rollout(tname, ncwd)',
      '    if not rpath: continue',
      '    try:',
      '      sz = os.path.getsize(rpath)',
      '      with open(rpath, "rb") as f:',
      '        if sz > 262144: f.seek(sz - 262144)',
      '        raw = f.read().decode("utf-8", "ignore")',
      '      if sz > 262144 and "\\n" in raw: raw = raw.split("\\n", 1)[1]',
      '      ents = []',
      '      for ln in raw.splitlines():',
      '        ln = ln.strip()',
      '        if ln.startswith("{"):',
      '          try: ents.append(json.loads(ln))',
      '          except Exception: pass',
      '      uidx = -1; ridx = -1; lprompt = None; lprompt_ts = 0; lreply = None; lreply_ts = 0; last_msg_ts = 0',
      '      for i in range(len(ents)-1, -1, -1):',
      '        e = ents[i]; tp = e.get("type"); pl = e.get("payload") or {}',
      '        if not isinstance(pl, dict): continue',
      '        ets = parse_ts_ms(e.get("timestamp"))',
      '        if tp == "event_msg" and pl.get("type") == "user_message":',
      '          pr = clean_prompt(pl.get("message"))',
      '          if pr:',
      '            if uidx < 0: uidx = i; lprompt = pr; lprompt_ts = ets',
      '            if ets > last_msg_ts: last_msg_ts = ets',
      '        elif tp == "response_item" and pl.get("type") == "message" and pl.get("role") == "user":',
      '          cs = pl.get("content") or []',
      '          txt = "\\n".join(str(b.get("text") or "").strip() for b in cs if isinstance(b, dict) and b.get("type") in ("input_text", "text") and isinstance(b.get("text"), str))',
      '          pr = clean_prompt(txt)',
      '          if pr:',
      '            if uidx < 0: uidx = i; lprompt = pr; lprompt_ts = ets',
      '            if ets > last_msg_ts: last_msg_ts = ets',
      '        elif tp == "response_item" and pl.get("type") == "message" and pl.get("role") == "assistant":',
      '          cs = pl.get("content") or []',
      '          txt = "\\n\\n".join(str(b.get("text") or "").strip() for b in cs if isinstance(b, dict) and b.get("type") in ("output_text", "text") and isinstance(b.get("text"), str)).strip()',
      '          if txt:',
      '            if ridx < 0: ridx = i; lreply = txt[:16000]; lreply_ts = ets',
      '            if ets > last_msg_ts: last_msg_ts = ets',
      '        elif tp == "event_msg" and pl.get("type") == "agent_message":',
      '          txt = str(pl.get("message") or "").strip()',
      '          if txt:',
      '            if ridx < 0: ridx = i; lreply = txt[:16000]; lreply_ts = ets',
      '            if ets > last_msg_ts: last_msg_ts = ets',
      '        if uidx >= 0 and ridx >= 0 and last_msg_ts > 0: break',
      '      has_reply = (ridx > uidx) if uidx >= 0 else (ridx >= 0)',
      '      ltool = None',
      '      pstart = (ridx + 1) if has_reply else ((uidx + 1) if uidx >= 0 else max(0, len(ents) - 20))',
      '      for i in range(len(ents)-1, pstart-1, -1):',
      '        e = ents[i]; pl = e.get("payload") or {}',
      '        if e.get("type") == "response_item" and isinstance(pl, dict) and pl.get("type") in ("function_call", "custom_tool_call") and pl.get("name"):',
      '          targs = pl.get("arguments") or pl.get("input") or {}',
      '          if isinstance(targs, str):',
      '            try: targs = json.loads(targs)',
      '            except Exception: targs = {}',
      '          compact = {}',
      '          if isinstance(targs, dict):',
      '            for k, v in list(targs.items())[:8]:',
      '              if isinstance(v, str): compact[k] = v[:200]',
      '          ltool = {"name": str(pl["name"]), "args": compact}',
      '          ets = parse_ts_ms(e.get("timestamp"))',
      '          if ets > last_msg_ts: last_msg_ts = ets',
      '          break',
      '      mtime_ms = int(os.path.getmtime(rpath) * 1000)',
      '      mod_ms = last_msg_ts if last_msg_ts > 0 else mtime_ms',
      '      out[pid] = {"title": rname or tname or None, "latestPrompt": lprompt, "latestPromptAtMs": lprompt_ts if lprompt_ts > 0 else None, "latestReply": {"text": lreply, "tsMs": lreply_ts or mod_ms} if lreply else None, "hasReplyForLatestPrompt": has_reply, "latestTool": ltool, "lastModifiedMs": mod_ms}',
      '    except Exception: pass',
      'finally:',
      '  if con is not None:',
      '    try: con.close()',
      '    except Exception: pass',
      'print(json.dumps(out, ensure_ascii=False))',
    ].join('\n');

    const cmd = `python3 -c ${shellQuote(pyScript)} ${shellQuote(JSON.stringify(valid))}`;
    try {
      const stdout = await this.execRemote(cmd, 8000);
      const parsed = JSON.parse(stdout) as Record<
        string,
        {
          title?: string | null;
          latestPrompt?: string | null;
          latestPromptAtMs?: number | null;
          latestReply?: { text?: string; tsMs?: number } | null;
          hasReplyForLatestPrompt?: boolean;
          latestTool?: { name?: string; args?: Record<string, unknown> } | null;
          lastModifiedMs?: number | null;
        }
      >;

      const map = new Map<string, NativeEnrichmentSignal>();
      for (const [paneId, rec] of Object.entries(parsed)) {
        const lastModifiedMs =
          typeof rec.lastModifiedMs === 'number' && Number.isFinite(rec.lastModifiedMs) && rec.lastModifiedMs > 0
            ? rec.lastModifiedMs
            : null;
        let latestReply: LatestReplySummary | null = null;
        if (rec.latestReply?.text) {
          const capMs =
            typeof rec.latestReply.tsMs === 'number' && rec.latestReply.tsMs > 0
              ? rec.latestReply.tsMs
              : lastModifiedMs ?? 0;
          latestReply = {
            format: 'markdown',
            preview: buildCompactPreview(rec.latestReply.text, 3, 240),
            fullText: rec.latestReply.text,
            capturedAt: capMs,
          };
        }
        const latestPrompt =
          typeof rec.latestPrompt === 'string' && rec.latestPrompt.trim() ? rec.latestPrompt.trim() : null;
        const hasReplyForLatestPrompt =
          typeof rec.hasReplyForLatestPrompt === 'boolean'
            ? rec.hasReplyForLatestPrompt
            : latestReply !== null;
        const isFresh = lastModifiedMs !== null && now - lastModifiedMs <= 90_000;
        const currentProgress =
          !hasReplyForLatestPrompt && isFresh && rec.latestTool?.name
            ? formatToolCallProgress(rec.latestTool.name, rec.latestTool.args ?? null)
            : null;

        const lastPromptAtMs =
          typeof rec.latestPromptAtMs === 'number' &&
          Number.isFinite(rec.latestPromptAtMs) &&
          rec.latestPromptAtMs > 0
            ? rec.latestPromptAtMs
            : null;
        map.set(paneId, {
          conversationTitle: rec.title?.trim() || null,
          latestReply,
          latestPrompt,
          hasReplyForLatestPrompt,
          currentProgress,
          lastModifiedMs,
          lastPromptAtMs,
          source: 'hybrid',
        });
      }

      this.remoteCodexCache = { fetchedAt: now, key: cacheKey, data: map };
      return map;
    } catch {
      const empty = new Map<string, NativeEnrichmentSignal>();
      this.remoteCodexCache = { fetchedAt: now, key: cacheKey, data: empty };
      return empty;
    }
  }

  private remoteStandaloneCache: {
    fetchedAt: number;
    key: string;
    sessions: StandaloneAgentSession[];
  } = {
    fetchedAt: 0,
    key: '',
    sessions: [],
  };

  private readonly remoteStandaloneByPid = new Map<number, CachedRemoteStandaloneSession>();

  private readonly remoteStandaloneTranscriptCache = new Map<
    string,
    { fetchedAt: number; data: StandaloneTranscriptResponse }
  >();

  /**
   * Discovers standalone (non-tmux) AI CLI processes running directly in remote SSH bash/zsh,
   * VS Code Remote SSH, GNU Screen, etc. over the existing SSH ControlMaster (cached 4s).
   * Strictly deduplicated against remote tmux PIDs and claimed conversation IDs.
   */
  public async listRemoteStandaloneAgents(opts?: {
    tmuxPids?: ReadonlySet<number>;
    claimedConversationIds?: ReadonlySet<string>;
  }): Promise<StandaloneAgentSession[]> {
    const tmuxPidsList = Array.from(opts?.tmuxPids ?? [])
      .filter((p) => Number.isInteger(p) && p > 0)
      .sort((a, b) => a - b);
    const claimedList = Array.from(opts?.claimedConversationIds ?? [])
      .map((c) => c.trim().toLowerCase())
      .filter(Boolean)
      .sort();

    const now = Date.now();
    const cacheKey = `${tmuxPidsList.join(',')}|${claimedList.join(',')}`;
    const standaloneTtlMs = this.remoteStandaloneCache.sessions.length > 0 ? 5_000 : 10_000;
    if (
      this.remoteStandaloneCache.key === cacheKey &&
      now - this.remoteStandaloneCache.fetchedAt < standaloneTtlMs
    ) {
      return this.remoteStandaloneCache.sessions;
    }

    const cfgArg = JSON.stringify({
      tmuxPids: tmuxPidsList,
      claimedConvIds: claimedList,
    });
    const cmd = `python3 -c ${shellQuote(REMOTE_STANDALONE_SCAN_SCRIPT)} ${shellQuote(cfgArg)}`;

    try {
      const stdout = await this.execRemote(cmd, 8000);
      const payload = JSON.parse(stdout) as RemoteStandaloneScanPayload;
      const { sessions, cachedByPid } = parseRemoteStandaloneScanOutput(payload, {
        tmuxPids: opts?.tmuxPids,
        claimedConversationIds: opts?.claimedConversationIds,
        now,
      });

      this.remoteStandaloneByPid.clear();
      for (const [pid, entry] of cachedByPid.entries()) {
        this.remoteStandaloneByPid.set(pid, entry);
      }

      this.remoteStandaloneCache = { fetchedAt: now, key: cacheKey, sessions };
      return sessions;
    } catch {
      // Fail safely (e.g. host without python3 or transient SSH blip) without disrupting tmux polling
      return this.remoteStandaloneCache.sessions.length > 0 &&
        now - this.remoteStandaloneCache.fetchedAt < 12_000
        ? this.remoteStandaloneCache.sessions
        : [];
    }
  }

  /**
   * Fetches the raw JSONL transcript tail for a remote standalone agent over SSH ControlMaster
   * and parses it locally using the exact same Agy / Claude / Codex turn parsers.
   */
  public async readRemoteStandaloneTranscript(
    paneKey: string,
    paneId: string,
    pane: PaneInfo | null,
    maxTurns = 40
  ): Promise<StandaloneTranscriptResponse> {
    const parsedPid = parseStandalonePaneId(paneId)?.pid ?? null;
    if (parsedPid === null) {
      throw new Error(`Invalid standalone paneId: ${paneId}`);
    }

    const cached = this.remoteStandaloneByPid.get(parsedPid) ?? null;
    if (!cached && !pane) {
      throw new Error(`Standalone session not found: ${paneKey}`);
    }

    const now = Date.now();
    const cacheKey = `${paneKey}:${maxTurns}`;
    const prevCached = this.remoteStandaloneTranscriptCache.get(cacheKey);
    const ttlMs = (cached?.session.isRunning || pane?.status === 'running') ? 1200 : 3000;
    if (prevCached && now - prevCached.fetchedAt < ttlMs) {
      return prevCached.data;
    }

    const agentKind = cached?.session.agentKind ?? pane?.agentKind ?? 'generic_agent';
    const transcriptSource =
      cached?.session.meta.transcriptSource ?? pane?.standaloneMeta?.transcriptSource ?? 'none';
    const conversationId = cached?.session.conversationId ?? pane?.conversationId ?? null;
    const cwd = cached?.session.cwd ?? pane?.currentPath ?? '';
    const transcriptPath = cached?.transcriptPath ?? null;

    if (
      transcriptSource === 'none' &&
      !transcriptPath &&
      !conversationId &&
      agentKind !== 'claude' &&
      agentKind !== 'codex'
    ) {
      return buildRemoteStandaloneTranscriptResponse({
        paneKey,
        paneId,
        cached,
        pane,
        payload: { found: false, source: 'none' },
        maxTurns,
        now,
      });
    }

    const reqArg = JSON.stringify({
      agentKind,
      transcriptSource,
      transcriptPath,
      conversationId,
      cwd,
      maxBytes: 786_432,
    });
    const cmd = `python3 -c ${shellQuote(REMOTE_STANDALONE_TRANSCRIPT_SCRIPT)} ${shellQuote(reqArg)}`;

    let payload: RemoteStandaloneTranscriptPayload = { found: false, source: transcriptSource };
    try {
      const stdout = await this.execRemote(cmd, 8000);
      payload = JSON.parse(stdout) as RemoteStandaloneTranscriptPayload;
    } catch {
      payload = { found: false, source: transcriptSource };
    }

    const response = buildRemoteStandaloneTranscriptResponse({
      paneKey,
      paneId,
      cached,
      pane,
      payload,
      maxTurns,
      now,
    });

    if (this.remoteStandaloneTranscriptCache.size > 48) {
      this.remoteStandaloneTranscriptCache.clear();
    }
    this.remoteStandaloneTranscriptCache.set(cacheKey, { fetchedAt: now, data: response });
    return response;
  }

  public async killSession(sessionName: string): Promise<void> {
    validateTmuxSessionName(sessionName);
    await this.execRemote(`tmux kill-session -t ${shellQuote(sessionName.trim())}`, 4000).catch(() => {});
  }

  private async closeControlMaster(): Promise<void> {
    const args = [
      '-o', `ControlPath=${this.controlPathPattern}`,
      ...(this.sshPort ? ['-p', String(this.sshPort)] : []),
      ...(this.sshUser && !this.sshHost.includes('@') ? ['-l', this.sshUser] : []),
      '-O', 'exit',
      '--',
      this.sshHost,
    ];
    await execFileAsync('ssh', args, { timeout: 3000 }).catch(() => {});
  }

  public async reconnect(): Promise<void> {
    this.status = {
      ...this.status,
      connectionState: 'connecting',
      errorMessage: null,
    };
    await this.closeControlMaster();
    await this.listPanes();
  }

  public async dispose(): Promise<void> {
    await this.closeControlMaster();
  }
}
