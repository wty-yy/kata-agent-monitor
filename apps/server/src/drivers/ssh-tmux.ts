import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  ALLOWED_TMUX_KEYS,
  normalizePasteForTmux,
  shouldUseAtomicPaste,
} from '@agent-monitor/shared';
import type { GoalProgress, GoalStepItem, GoalStepStatus, GoalWorkMode, LatestReplySummary } from '@agent-monitor/shared';
import {
  buildCompactPreview,
  cleanSingleLineText,
  formatToolCallProgress,
  stripAnsi,
} from '../enrichment/terminal-cleaner.js';
import type { NativeEnrichmentSignal } from '../engine/state-machine.js';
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
  HostDriver,
  HostDriverStatus,
  NewWindowOptions,
  PaneFrameResult,
  PaneZoomResult,
  PasteImageResult,
  RawTmuxPane,
} from './types.js';

const execFileAsync = promisify(execFile);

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
      // Exit code 1 from remote tmux when no server is running (as opposed to SSH exit code 255)
      if (e.code !== 255 && isTmuxNoServerError(errText)) {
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
    // Single SSH ControlMaster round-trip: inject input, allow TUI 20ms to repaint, and capture frame immediately
    const combinedCmd = `tmux send-keys -t ${qp} -H ${hexArgs.join(' ')} && sleep 0.02 && ${captureCmd}`;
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
    validateTmuxSessionName(sessionName);
    const parts = ['tmux', 'new-window', '-t', shellQuote(sessionName.trim())];
    if (opts?.windowName?.trim()) {
      parts.push('-n', shellQuote(opts.windowName.trim()));
    }
    if (opts?.cwd?.trim()) {
      parts.push('-c', shellQuote(opts.cwd.trim()));
    }
    if (opts?.command?.trim()) {
      parts.push(shellQuote(opts.command.trim()));
    }
    await this.execRemote(parts.join(' '), 8000);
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
    data: { byConvId: new Map(), pidToConvId: new Map() },
  };

  /**
   * Optional batched remote Antigravity enrichment over the existing SSH ControlMaster.
   * Resolves missing conversation UUIDs via remote /proc/<pid> (cmdline + presence/*.lock)
   * and reads remote ~/.gemini/antigravity-cli (and ~/.agy*-home) SQLite + transcript tail + swarm state
   * in a single fast read-only python3 call (cached 4s). Silently falls back to tmux capture if unavailable.
   */
  public async enrichRemoteAgy(
    conversationIds: string[],
    pids: number[] = []
  ): Promise<RemoteAgyEnrichmentResult> {
    const validIds = [...new Set(conversationIds.filter((id) => /^[0-9a-f-]{8,}$/i.test(id)))].slice(0, 32);
    const validPids = [...new Set(pids.filter((pid) => Number.isInteger(pid) && pid > 0))].slice(0, 32);
    if (validIds.length === 0 && validPids.length === 0) {
      return { byConvId: new Map(), pidToConvId: new Map() };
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
      'def resolve_pid(root_pid):',
      '  vis, q = set(), [(root_pid, 0)]',
      '  while q and len(vis) < 32:',
      '    p, d = q.pop(0)',
      '    if p in vis: continue',
      '    vis.add(p)',
      '    try:',
      '      cmd = open(f"/proc/{p}/cmdline", "rb").read().replace(b"\\x00", b" ").decode("utf-8", "ignore").strip()',
      '      m = CONV_RE.search(cmd)',
      '      if m: return m.group(1).lower()',
      '    except Exception: pass',
      '    try:',
      '      for fd in os.listdir(f"/proc/{p}/fd"):',
      '        try:',
      '          t = os.readlink(f"/proc/{p}/fd/{fd}")',
      '          m = PRES_RE.search(t)',
      '          if m: return m.group(1).lower()',
      '        except Exception: pass',
      '    except Exception: pass',
      '    if d < 4:',
      '      try:',
      '        for tid in os.listdir(f"/proc/{p}/task"):',
      '          try:',
      '            for tok in open(f"/proc/{p}/task/{tid}/children").read().split():',
      '              cp = int(tok)',
      '              if cp > 0 and cp not in vis: q.append((cp, d + 1))',
      '          except Exception: pass',
      '      except Exception: pass',
      '  return None',
      'pid_map = {}',
      'for pv in pids:',
      '  rcid = resolve_pid(pv)',
      '  if rcid:',
      '    pid_map[str(pv)] = rcid',
      '    if rcid not in ids: ids.append(rcid)',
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
      '      row = con.execute("SELECT title,preview,status,not_fully_idle,step_count,last_modified_time FROM conversation_summaries WHERE conversation_id=?", (cid,)).fetchone()',
      '      if not row: continue',
      '      ts = parse_ts(row[5])',
      '      sc = 3 if row[2] == "CASCADE_RUN_STATUS_RUNNING" else (2 if row[3] else (1 if row[2] else 0))',
      '      same_step = best is not None and row[4] == best[4] and sc > best_sc and abs(ts - best_ts) <= 5.0',
      '      if best is None or ts > best_ts + 2.0 or (abs(ts - best_ts) <= 2.0 and sc > best_sc) or same_step:',
      '        best, best_ts, best_sc = row, ts, sc',
      '    except Exception: pass',
      '  return best',
      'SWARM_TOOLS = {"swarm", "swarm_wait", "post_message", "read_board"}',
      'DONE_RE = re.compile(r"^(?:@[a-z0-9_-]+\\s+)*\\[done\\](?:\\s|$)", re.I)',
      'SYS_ONLY_RE = re.compile(r"<SYSTEM_MESSAGE>|<CONTEXT_SUMMARY>|^The following is a <SYSTEM_MESSAGE>|^\\[Message\\]\\s+timestamp=|^\\[board\\]\\s+", re.I)',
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
      '    item = {"title": s[0] if s else None, "status": s[2] if s else "", "notFullyIdle": bool(s[3]) if s else False, "stepCount": int(s[4]) if s else 0, "lastModified": s[5] if s else None, "steps": [], "isGoal": False, "goalTitle": None, "schedule": None, "hasRunningBg": False, "latestReply": None, "latestPrompt": None, "hasReplyForLatestPrompt": False, "latestTool": None, "latestThought": None, "swarm": None}',
      '    has_swarm_turn = False',
      '    bdir = find_bdir(cid)',
      '    for fn in ("transcript_full.jsonl", "transcript.jsonl"):',
      '      tp = os.path.join(bdir, ".system_generated", "logs", fn)',
      '      if os.path.exists(tp):',
      '        try:',
      '          sz = os.path.getsize(tp)',
      '          with open(tp, "rb") as f:',
      '            if sz > 327680: f.seek(sz - 327680)',
      '            raw = f.read().decode("utf-8", "ignore")',
      '          if sz > 327680 and "\\n" in raw: raw = raw.split("\\n", 1)[1]',
      '          ents = []',
      '          for ln in raw.splitlines():',
      '            ln = ln.strip()',
      '            if ln.startswith("{"):',
      '              try: ents.append(json.loads(ln))',
      '              except Exception: pass',
      '          ridx = -1',
      '          for i in range(len(ents)-1, -1, -1):',
      '            txt = extract_asst_text(ents[i])',
      '            if txt:',
      '              ridx = i',
      '              item["latestReply"] = {"text": txt[:16000], "createdAt": ents[i].get("created_at")}',
      '              break',
      '          uidx = -1',
      '          for i in range(len(ents)-1, -1, -1):',
      '            if is_user_cand(ents[i]):',
      '              pr = extract_user_prompt(ents[i].get("content"))',
      '              if not pr: continue',
      '              uidx = i',
      '              item["latestPrompt"] = pr',
      '              raw_c = ents[i].get("content") if isinstance(ents[i].get("content"), str) else ""',
      '              if re.search(r"(?:^|\\s)/swarm\\b", raw_c, re.I): has_swarm_turn = True',
      '              if re.search(r"(?:^|\\s)/goal\\b|<GOAL", raw_c, re.I):',
      '                item["isGoal"] = True',
      '                body = re.sub(r"^/goal\\b\\s*", "", pr, flags=re.I).strip()',
      '                item["goalTitle"] = body[:72] if body else None',
      '              break',
      '          item["hasReplyForLatestPrompt"] = (ridx > uidx) if uidx >= 0 else (ridx >= 0)',
      '          pstart = (ridx + 1) if item["hasReplyForLatestPrompt"] else ((uidx + 1) if uidx >= 0 else max(0, len(ents) - 20))',
      '          for i in range(len(ents)-1, pstart-1, -1):',
      '            e = ents[i]',
      '            if item["latestTool"] is None and isinstance(e.get("tool_calls"), list) and e["tool_calls"]:',
      '              for tc in reversed(e["tool_calls"]):',
      '                if isinstance(tc, dict) and tc.get("name"):',
      '                  targs = tc.get("args") or tc.get("arguments") or {}',
      '                  if isinstance(targs, str):',
      '                    try: targs = json.loads(targs)',
      '                    except Exception: targs = {}',
      '                  compact = {}',
      '                  if isinstance(targs, dict):',
      '                    for k, v in list(targs.items())[:12]:',
      '                      if isinstance(v, str): compact[k] = v[:240]',
      '                      elif isinstance(v, (int, float, bool)): compact[k] = v',
      '                      elif k == "questions" and isinstance(v, list) and v and isinstance(v[0], dict): compact["question"] = str(v[0].get("question") or "")[:180]',
      '                  item["latestTool"] = {"name": str(tc["name"]), "args": compact}',
      '                  break',
      '            if item["latestThought"] is None:',
      '              th = e.get("thinking") or e.get("thought")',
      '              if isinstance(th, str) and th.strip(): item["latestThought"] = th.strip()[:200]',
      '            if item["latestTool"] is not None: break',
      '          scan_start = max(0, uidx if uidx >= 0 else len(ents)-60)',
      '          for idx in range(scan_start, len(ents)):',
      '            e = ents[idx]',
      '            if e.get("type") == "PLANNER_RESPONSE":',
      '              for tc in (e.get("tool_calls") or []):',
      '                nm = tc.get("name")',
      '                if nm in SWARM_TOOLS: has_swarm_turn = True',
      '                args = tc.get("args") or tc.get("arguments") or {}',
      '                if isinstance(args, str):',
      '                  try: args = json.loads(args)',
      '                  except Exception: args = {}',
      '                if nm == "update_steps" and isinstance(args, dict) and "steps" in args:',
      '                  st = args["steps"]',
      '                  if isinstance(st, str):',
      '                    try: st = json.loads(st)',
      '                    except Exception: st = []',
      '                  if isinstance(st, list) and st: item["steps"] = st',
      '                elif nm == "schedule" and isinstance(args, dict):',
      '                  item["schedule"] = {"dur": args.get("DurationSeconds"), "cron": args.get("CronExpression"), "prompt": str(args.get("Prompt") or "")[:120], "createdAt": e.get("created_at")}',
      '            elif e.get("type") == "SYSTEM_MESSAGE":',
      '              if isinstance(e.get("content"), str) and "[board]" in e["content"]: has_swarm_turn = True',
      '              if item["schedule"] and not item["schedule"].get("cron"): item["schedule"] = None',
      '          for e in ents[max(scan_start, len(ents)-5):]:',
      '            if e.get("type") == "GENERIC" and str(e.get("status","")).upper() == "RUNNING": item["hasRunningBg"] = True',
      '        except Exception: pass',
      '        break',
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
      '        db_checked = working_all = working_nm = 0',
      '        for k, v in live:',
      '          wcid = str(v.get("conversation_id") or "").strip()',
      '          if not wcid: continue',
      '          ws = query_summary(wcid)',
      '          if ws:',
      '            if k != "monitor": db_checked += 1',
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
      '            for l in blines[-12:]:',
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
      '        if len(live_nm) > 0:',
      '          if db_checked > 0:',
      '            sact = (working_nm > 0) or (not concluded and bmt is not None and (now_t - bmt) <= 120 and engaged)',
      '          else:',
      '            sact = (not concluded and bmt is not None and (now_t - bmt) <= 900 and engaged)',
      '          if sact:',
      '            item["swarm"] = {"title": title or "Swarm", "activeWorkers": working_all if working_all > 0 else len(live_nm), "totalWorkers": len(live) if len(live) > 0 else len(ms), "postCount": post_cnt}',
      '      except Exception: pass',
      '    out[cid] = item',
      'finally:',
      '  for con in cons:',
      '    try: con.close()',
      '    except Exception: pass',
      'print(json.dumps({"items": out, "pidMap": pid_map}, ensure_ascii=False))',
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
          steps?: Array<{ title?: string; status?: string }>;
          isGoal?: boolean;
          goalTitle?: string | null;
          schedule?: { dur?: unknown; cron?: unknown; prompt?: string; createdAt?: string } | null;
          hasRunningBg?: boolean;
          latestReply?: { text?: string; createdAt?: string } | null;
          latestPrompt?: string | null;
          hasReplyForLatestPrompt?: boolean;
          latestTool?: { name?: string; args?: Record<string, unknown> } | null;
          latestThought?: string | null;
          swarm?: { title?: string; activeWorkers?: number; totalWorkers?: number; postCount?: number } | null;
        }>;
        pidMap?: Record<string, string>;
      };
      const parsed = envelope.items ?? {};
      const pidToConvId = new Map<number, string>();
      for (const [k, v] of Object.entries(envelope.pidMap ?? {})) {
        const num = Number.parseInt(k, 10);
        if (Number.isFinite(num) && num > 0 && typeof v === 'string' && v.trim()) {
          pidToConvId.set(num, v.trim().toLowerCase());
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

        let scheduleInfo: GoalProgress['scheduleInfo'] = null;
        if (rec.schedule && (rec.notFullyIdle || rec.hasRunningBg)) {
          const cron = typeof rec.schedule.cron === 'string' && rec.schedule.cron.trim() ? rec.schedule.cron.replace(/^"|"$/g, '') : null;
          const durNum = Number.parseFloat(String(rec.schedule.dur ?? '').replace(/^"|"$/g, ''));
          if (cron) {
            scheduleInfo = { kind: 'cron', intervalText: `Cron ${cron}`, prompt: rec.schedule.prompt ?? null, nextWakeAt: null };
          } else if (Number.isFinite(durNum) && durNum > 0) {
            scheduleInfo = {
              kind: 'timer',
              intervalText: durNum < 60 ? `每 ${Math.round(durNum)}s` : `每 ${Math.round(durNum / 60)} 分钟`,
              prompt: rec.schedule.prompt ?? null,
              nextWakeAt: null,
            };
          }
        }

        const swarmActive = Boolean(rec.swarm && (rec.swarm.activeWorkers ?? 0) > 0);
        const modMs = rec.lastModified ? Date.parse(rec.lastModified.replace(' ', 'T').replace(/\.(\d{3})\d+/, '.$1')) : NaN;
        const lastModifiedMs = Number.isFinite(modMs) ? modMs : null;
        const isFresh = lastModifiedMs !== null && now - lastModifiedMs <= 60 * 60 * 1000;
        const isMonitoring = !isRunning && (Boolean(scheduleInfo) || swarmActive || Boolean(rec.hasRunningBg) || Boolean(rec.notFullyIdle && isFresh) || Boolean(rec.isGoal && hasUnfinished && isFresh));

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
          } else if (rec.hasRunningBg) {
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
          currentProgress,
          goalProgress,
          lastModifiedMs,
          source: 'hybrid',
        });
      }

      const result: RemoteAgyEnrichmentResult = { byConvId: map, pidToConvId };
      this.remoteEnrichCache = { fetchedAt: now, key: cacheKey, data: result };
      return result;
    } catch {
      const empty: RemoteAgyEnrichmentResult = { byConvId: new Map(), pidToConvId: new Map() };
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
      '      uidx = -1; ridx = -1; lprompt = None; lreply = None; lreply_ts = 0; last_msg_ts = 0',
      '      for i in range(len(ents)-1, -1, -1):',
      '        e = ents[i]; tp = e.get("type"); pl = e.get("payload") or {}',
      '        if not isinstance(pl, dict): continue',
      '        ets = parse_ts_ms(e.get("timestamp"))',
      '        if tp == "event_msg" and pl.get("type") == "user_message":',
      '          pr = clean_prompt(pl.get("message"))',
      '          if pr:',
      '            if uidx < 0: uidx = i; lprompt = pr',
      '            if ets > last_msg_ts: last_msg_ts = ets',
      '        elif tp == "response_item" and pl.get("type") == "message" and pl.get("role") == "user":',
      '          cs = pl.get("content") or []',
      '          txt = "\\n".join(str(b.get("text") or "").strip() for b in cs if isinstance(b, dict) and b.get("type") in ("input_text", "text") and isinstance(b.get("text"), str))',
      '          pr = clean_prompt(txt)',
      '          if pr:',
      '            if uidx < 0: uidx = i; lprompt = pr',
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
      '      out[pid] = {"title": rname or tname or None, "latestPrompt": lprompt, "latestReply": {"text": lreply, "tsMs": lreply_ts or mod_ms} if lreply else None, "hasReplyForLatestPrompt": has_reply, "latestTool": ltool, "lastModifiedMs": mod_ms}',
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

        map.set(paneId, {
          conversationTitle: rec.title?.trim() || null,
          latestReply,
          latestPrompt,
          hasReplyForLatestPrompt,
          currentProgress,
          lastModifiedMs,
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
