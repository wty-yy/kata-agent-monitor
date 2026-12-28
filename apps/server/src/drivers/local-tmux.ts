import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  ALLOWED_TMUX_KEYS,
  makeScopedTmuxPaneId,
  makeScopedTmuxSessionId,
  makeScopedTmuxWindowId,
  normalizePasteForTmux,
  parseScopedTmuxPaneId,
  parseScopedTmuxWindowId,
  shouldUseAtomicPaste,
  type AgyVariantInfo,
  type HostPathsResponse,
} from '@agent-monitor/shared';
import { stripAnsi } from '../enrichment/terminal-cleaner.js';
import {
  createLocalAgySwitchTransport,
  discoverLocalAgyVariants,
  type AgySwitchTransport,
} from './agy-switch.js';
import { discoverLiveExtraTmuxSockets } from './local-tmux-sockets.js';
import {
  expandLocalTilde,
  parseCreatedPaneOutput,
  parseMovedPaneOutput,
  parseMoveSourceMeta,
  parseMoveTargetWindowMeta,
  parsePaneGeometries,
  planNextPaneSplit,
  TMUX_CREATED_PANE_FORMAT,
  TMUX_MOVE_SOURCE_META_FORMAT,
  TMUX_MOVE_TARGET_WINDOW_META_FORMAT,
  TMUX_WINDOW_META_FORMAT,
  TMUX_WINDOW_PANES_LAYOUT_FORMAT,
  validateNoControlChars,
  validateTmuxWindowId,
} from './pane-layout.js';
import { listLocalPaths } from './path-suggest.js';
import {
  chunkUtf8Buffer,
  clampCaptureLines,
  delay,
  isTmuxNoServerError,
  parseTmuxListPanes,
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
  TmuxWindowSizeMode,
  WindowResizeResult,
} from './types.js';

const execFileAsync = promisify(execFile);

interface ExecError extends Error {
  code?: string | number;
  stderr?: string;
  stdout?: string;
}

function runTmuxWithStdin(args: string[], stdinText: string, timeoutMs = 8000): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('tmux', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`tmux ${args[0]} timed out`));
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
        reject(new Error(stderr.trim() || `tmux ${args[0]} exited with code ${code}`));
      }
    });

    child.stdin.on('error', () => {
      // Ignore EPIPE if tmux exits before consuming all stdin; close handler reports the exit code
    });

    child.stdin.write(stdinText, 'utf8');
    child.stdin.end();
  });
}

const XCLIP_SAFE_MAX_BYTES = 3 * 1024 * 1024;

const LOCAL_TMUX_FRAME_META_FORMAT =
  '#{pane_width}\t#{pane_height}\t#{cursor_x}\t#{cursor_y}\t#{cursor_flag}\t#{alternate_on}\t#{history_size}\t#{mouse_any_flag}\t#{mouse_button_flag}\t#{mouse_standard_flag}\t#{mouse_sgr_flag}';

export interface ParsedLocalTmuxCombinedFrame {
  width: number;
  height: number;
  cursorX: number;
  cursorY: number;
  cursorVisible: boolean;
  alternateOn: boolean;
  historySize: number;
  mouseEnabled: boolean;
  mouseSgr: boolean;
  screenAnsi: string;
}

/**
 * Parses the stdout of a single chained `tmux display-message -p ... ; capture-pane -e -p ...`
 * invocation where line 1 ends with `\t${sep}` and all subsequent bytes are `screenAnsi`.
 */
export function parseLocalTmuxCombinedFrameOutput(
  raw: string,
  sep: string
): ParsedLocalTmuxCombinedFrame {
  const nlIdx = raw.indexOf('\n');
  const metaLine = (nlIdx >= 0 ? raw.slice(0, nlIdx) : raw).replace(/\r$/, '');
  const parts = metaLine.split('\t');
  if (parts.length < 12 || parts[11] !== sep) {
    throw new Error('Failed to parse combined local tmux pane frame');
  }
  const screenAnsi = nlIdx >= 0 ? raw.slice(nlIdx + 1) : '';
  return {
    width: Math.max(20, Number.parseInt(parts[0] ?? '80', 10) || 80),
    height: Math.max(5, Number.parseInt(parts[1] ?? '24', 10) || 24),
    cursorX: Math.max(0, Number.parseInt(parts[2] ?? '0', 10) || 0),
    cursorY: Math.max(0, Number.parseInt(parts[3] ?? '0', 10) || 0),
    cursorVisible: parts[4] !== '0',
    alternateOn: parts[5] === '1',
    historySize: Math.max(0, Number.parseInt(parts[6] ?? '0', 10) || 0),
    mouseEnabled: parts[7] === '1' || parts[8] === '1' || parts[9] === '1',
    mouseSgr: parts[10] === '1',
    screenAnsi,
  };
}

export interface LocalTmuxDriverOptions {
  /** Pin this driver exclusively to a single named tmux socket (`tmux -L <socketName>`). */
  socketName?: string;
  /**
   * Auto-discover live extra local named tmux servers (e.g. `tmux -L trainmon_site_ai`)
   * in addition to the default socket. Defaults to `true` when `socketName` is omitted,
   * and `false` when `socketName` is pinned (keeps isolated test drivers strictly scoped).
   */
  discoverExtraSockets?: boolean;
  /** Optional custom socket discovery hook for unit tests. */
  extraSocketDiscovery?: () => string[];
  /** Optional custom agy variant discovery hook for unit tests. */
  agyVariantDiscovery?: () => AgyVariantInfo[];
}

export class LocalTmuxDriver implements HostDriver {
  public readonly hostId = 'local';
  public readonly isLocal = true;
  private readonly socketName?: string;
  private readonly discoverExtraSockets: boolean;
  private readonly extraSocketDiscovery: () => string[];
  private readonly agyVariantDiscovery: () => AgyVariantInfo[];
  private lastXclipPgid: number | null = null;

  private status: HostDriverStatus = {
    connectionState: 'connecting',
    latencyMs: null,
    lastSeenAt: null,
    errorMessage: null,
  };

  constructor(options?: LocalTmuxDriverOptions) {
    this.socketName = options?.socketName;
    this.discoverExtraSockets = options?.discoverExtraSockets ?? !options?.socketName;
    this.extraSocketDiscovery = options?.extraSocketDiscovery ?? (() => discoverLiveExtraTmuxSockets());
    this.agyVariantDiscovery = options?.agyVariantDiscovery ?? (() => discoverLocalAgyVariants());
  }

  public getStatus(): HostDriverStatus {
    return { ...this.status };
  }

  private withSocket(args: string[], socketName?: string): string[] {
    const effective = socketName ?? this.socketName;
    return effective ? ['-L', effective, ...args] : args;
  }

  private resolvePaneTarget(paneId: string): { socketName?: string; rawPaneId: string } {
    if (this.discoverExtraSockets) {
      const scoped = parseScopedTmuxPaneId(paneId);
      if (scoped) {
        return { socketName: scoped.socketName, rawPaneId: scoped.rawPaneId };
      }
    }
    validateTmuxPaneId(paneId);
    return { socketName: this.socketName, rawPaneId: paneId };
  }

  private resolveMovePaneSource(paneId: string): {
    socketName?: string;
    rawPaneId: string;
    logicalSocket?: string;
    scoped: boolean;
  } {
    const scoped = parseScopedTmuxPaneId(paneId);
    if (scoped) {
      if (this.discoverExtraSockets) {
        return {
          socketName: scoped.socketName,
          rawPaneId: scoped.rawPaneId,
          logicalSocket: scoped.socketName,
          scoped: true,
        };
      }
      if (this.socketName && scoped.socketName === this.socketName) {
        return {
          socketName: this.socketName,
          rawPaneId: scoped.rawPaneId,
          logicalSocket: undefined,
          scoped: true,
        };
      }
      throw new Error('Cannot move pane across different tmux sockets');
    }
    const resolved = this.resolvePaneTarget(paneId);
    return {
      socketName: resolved.socketName,
      rawPaneId: resolved.rawPaneId,
      logicalSocket: undefined,
      scoped: false,
    };
  }

  private resolveMoveWindowTarget(windowId: string): {
    socketName?: string;
    rawWindowId: string;
    logicalSocket?: string;
    scoped: boolean;
  } {
    const scoped = parseScopedTmuxWindowId(windowId);
    if (scoped) {
      if (this.discoverExtraSockets) {
        return {
          socketName: scoped.socketName,
          rawWindowId: scoped.rawWindowId,
          logicalSocket: scoped.socketName,
          scoped: true,
        };
      }
      if (this.socketName && scoped.socketName === this.socketName) {
        return {
          socketName: this.socketName,
          rawWindowId: scoped.rawWindowId,
          logicalSocket: undefined,
          scoped: true,
        };
      }
      throw new Error('Cannot move pane across different tmux sockets');
    }
    validateTmuxWindowId(windowId);
    return {
      socketName: this.socketName,
      rawWindowId: windowId,
      logicalSocket: undefined,
      scoped: false,
    };
  }

  private async execTmux(args: string[], timeoutMs = 5000, socketName?: string): Promise<string> {
    const { stdout } = await execFileAsync('tmux', this.withSocket(args, socketName), {
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      encoding: 'utf8',
    });
    return stdout;
  }

  private async listExtraSocketPanes(): Promise<RawTmuxPane[]> {
    if (!this.discoverExtraSockets) return [];
    let socketNames: string[];
    try {
      socketNames = this.extraSocketDiscovery();
    } catch {
      return [];
    }
    if (socketNames.length === 0) return [];

    const batches = await Promise.all(
      socketNames.map(async (sockName): Promise<RawTmuxPane[]> => {
        if (!sockName || sockName === 'default' || sockName === this.socketName) return [];
        try {
          const stdout = await this.execTmux(
            ['list-panes', '-a', '-F', TMUX_LIST_PANES_FORMAT],
            4000,
            sockName
          );
          return parseTmuxListPanes(stdout).map((pane) => ({
            ...pane,
            sessionId: makeScopedTmuxSessionId(sockName, pane.sessionId),
            windowId: makeScopedTmuxWindowId(sockName, pane.windowId),
            paneId: makeScopedTmuxPaneId(sockName, pane.paneId),
            tmuxSocket: sockName,
          }));
        } catch {
          // Socket may have closed between discovery and query; skip cleanly
          return [];
        }
      })
    );

    const merged: RawTmuxPane[] = [];
    for (const list of batches) {
      for (const pane of list) {
        merged.push(pane);
      }
    }
    return merged;
  }

  public async listPanes(): Promise<RawTmuxPane[]> {
    const startedAt = Date.now();
    let primaryPanes: RawTmuxPane[];
    try {
      const stdout = await this.execTmux(['list-panes', '-a', '-F', TMUX_LIST_PANES_FORMAT], 5000);
      primaryPanes = parseTmuxListPanes(stdout);
    } catch (err) {
      const e = err as ExecError;
      const errText = `${e.stderr ?? ''} ${e.message ?? ''}`.trim();
      if (isTmuxNoServerError(errText)) {
        primaryPanes = [];
      } else {
        const message =
          e.code === 'ENOENT' ? 'tmux executable not found on local host' : errText || 'tmux list-panes failed';
        this.status = {
          connectionState: 'error',
          latencyMs: null,
          lastSeenAt: this.status.lastSeenAt,
          errorMessage: message.slice(0, 240),
        };
        throw new Error(message);
      }
    }

    const extraPanes = await this.listExtraSocketPanes();
    const latencyMs = Math.max(0, Date.now() - startedAt);
    this.status = {
      connectionState: 'connected',
      latencyMs,
      lastSeenAt: Date.now(),
      errorMessage: null,
    };
    return extraPanes.length > 0 ? [...primaryPanes, ...extraPanes] : primaryPanes;
  }

  public async capturePane(paneId: string, lines = 300): Promise<CaptureResult> {
    const { socketName, rawPaneId } = this.resolvePaneTarget(paneId);
    const n = clampCaptureLines(lines);
    const ansi = await this.execTmux(
      ['capture-pane', '-e', '-p', '-S', `-${n}`, '-t', rawPaneId],
      5000,
      socketName
    );
    return {
      ansi,
      plain: stripAnsi(ansi),
    };
  }

  /**
   * Captures plain text of multiple local tmux panes in batched chained `tmux` commands
   * (grouped by socket, up to 24 panes per invocation) to avoid spawning dozens of
   * individual `tmux capture-pane` subprocesses every poll tick.
   * Returns `null` if any batch command fails (e.g. a pane vanished mid-poll) so callers
   * can cleanly fall back to per-pane `capturePane`.
   */
  public async capturePanesBatch(
    paneIds: string[],
    lines = 160
  ): Promise<Map<string, string> | null> {
    const uniqueIds = [...new Set(paneIds)];
    if (uniqueIds.length === 0) return new Map();

    const bySocket = new Map<string, Array<{ paneId: string; rawPaneId: string; socketName?: string }>>();
    for (const paneId of uniqueIds) {
      let target: { socketName?: string; rawPaneId: string };
      try {
        target = this.resolvePaneTarget(paneId);
      } catch {
        return null;
      }
      const key = target.socketName ?? '';
      let bucket = bySocket.get(key);
      if (!bucket) {
        bucket = [];
        bySocket.set(key, bucket);
      }
      bucket.push({ paneId, rawPaneId: target.rawPaneId, socketName: target.socketName });
    }

    const n = clampCaptureLines(lines);
    const CHUNK_SIZE = 24;
    const result = new Map<string, string>();

    try {
      const chunkTasks: Array<Promise<void>> = [];
      for (const bucket of bySocket.values()) {
        for (let offset = 0; offset < bucket.length; offset += CHUNK_SIZE) {
          const chunk = bucket.slice(offset, offset + CHUNK_SIZE);
          const socketName = chunk[0].socketName;
          chunkTasks.push(
            (async () => {
              const sep = `<<<AM_LCAP_${crypto.randomBytes(6).toString('hex')}>>>`;
              const args: string[] = [];
              for (const item of chunk) {
                if (args.length > 0) args.push(';');
                args.push(
                  'display-message',
                  '-p',
                  `${sep}\t${item.paneId}`,
                  ';',
                  'capture-pane',
                  '-p',
                  '-S',
                  `-${n}`,
                  '-t',
                  item.rawPaneId
                );
              }
              const stdout = await this.execTmux(args, 8000, socketName);
              const rawLines = stdout.split('\n');
              if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') {
                rawLines.pop();
              }
              const prefix = `${sep}\t`;
              let currentId: string | null = null;
              let bodyLines: string[] = [];
              const flush = () => {
                if (currentId !== null) {
                  result.set(
                    currentId,
                    bodyLines.length > 0 ? `${bodyLines.join('\n')}\n` : ''
                  );
                }
              };
              for (const line of rawLines) {
                if (line.startsWith(prefix)) {
                  flush();
                  currentId = line.slice(prefix.length).trim();
                  bodyLines = [];
                } else if (currentId !== null) {
                  bodyLines.push(line);
                }
              }
              flush();
            })()
          );
        }
      }
      await Promise.all(chunkTasks);
      if (result.size !== uniqueIds.length) {
        return null;
      }
      return result;
    } catch {
      return null;
    }
  }

  public async capturePaneFrame(paneId: string, historyLines = 400): Promise<PaneFrameResult> {
    const { socketName, rawPaneId } = this.resolvePaneTarget(paneId);
    const n = historyLines <= 0 ? 0 : clampCaptureLines(historyLines);
    const sep = `<<<AM_FRAME_${crypto.randomBytes(6).toString('hex')}>>>`;

    // Combine display-message + capture-pane into a single tmux `;` command chain
    // to cut local capture subprocess spawn overhead ~50% (especially on alt-screen TUIs).
    const combinedRaw = await this.execTmux(
      [
        'display-message',
        '-p',
        '-t',
        rawPaneId,
        `${LOCAL_TMUX_FRAME_META_FORMAT}\t${sep}`,
        ';',
        'capture-pane',
        '-e',
        '-p',
        '-t',
        rawPaneId,
      ],
      4000,
      socketName
    );

    const parsed = parseLocalTmuxCombinedFrameOutput(combinedRaw, sep);

    let historyAnsi = '';
    if (!parsed.alternateOn && parsed.historySize > 0 && n > 0) {
      const fetchLines = Math.min(n, parsed.historySize);
      historyAnsi = await this.execTmux(
        ['capture-pane', '-e', '-p', '-S', `-${fetchLines}`, '-E', '-1', '-t', rawPaneId],
        4000,
        socketName
      ).catch(() => '');
    }

    return {
      width: parsed.width,
      height: parsed.height,
      cursorX: parsed.cursorX,
      cursorY: parsed.cursorY,
      cursorVisible: parsed.cursorVisible,
      alternateOn: parsed.alternateOn,
      mouseEnabled: parsed.mouseEnabled,
      mouseSgr: parsed.mouseSgr,
      historyAnsi,
      screenAnsi: parsed.screenAnsi,
    };
  }

  public async sendRawInput(paneId: string, data: string): Promise<void> {
    const { socketName, rawPaneId } = this.resolvePaneTarget(paneId);
    if (!data) return;
    const chunks = chunkUtf8Buffer(Buffer.from(data, 'utf8'), 2048);
    // Chunk raw hex bytes at safe UTF-8 boundaries so large inputs never split multi-byte chars
    for (const slice of chunks) {
      const hexArgs: string[] = [];
      for (const byte of slice) {
        hexArgs.push(byte.toString(16).padStart(2, '0'));
      }
      await this.execTmux(['send-keys', '-t', rawPaneId, '-H', ...hexArgs], 5000, socketName);
    }
  }

  public async sendRawInputAndCapture(
    paneId: string,
    data: string,
    historyLines = 400
  ): Promise<PaneFrameResult> {
    if (data) {
      await this.sendRawInput(paneId, data);
      await delay(18);
    }
    return this.capturePaneFrame(paneId, historyLines);
  }

  public async pasteText(paneId: string, text: string): Promise<void> {
    const { socketName, rawPaneId } = this.resolvePaneTarget(paneId);
    const normalized = normalizePasteForTmux(text);
    if (!normalized) return;

    const bufferName = `_am_buf_${crypto.randomBytes(6).toString('hex')}`;
    try {
      // Single-spawn atomic load + bracketed paste (-d deletes buffer, -p respects pane 2004h mode)
      await runTmuxWithStdin(
        this.withSocket(
          [
            'load-buffer',
            '-b',
            bufferName,
            '-',
            ';',
            'paste-buffer',
            '-d',
            '-p',
            '-b',
            bufferName,
            '-t',
            rawPaneId,
          ],
          socketName
        ),
        normalized,
        10_000
      );
    } catch (err) {
      // Best-effort cleanup in case load-buffer succeeded before paste-buffer failed
      await this.execTmux(['delete-buffer', '-b', bufferName], 3000, socketName).catch(() => {});
      throw err;
    }
  }

  public async pasteTextAndCapture(
    paneId: string,
    text: string,
    historyLines = 400
  ): Promise<PaneFrameResult> {
    this.resolvePaneTarget(paneId);
    const normalized = normalizePasteForTmux(text);
    if (normalized) {
      await this.pasteText(paneId, normalized);
      await delay(25);
    }
    return this.capturePaneFrame(paneId, historyLines);
  }

  private terminateTrackedXclip(): void {
    if (this.lastXclipPgid === null) return;
    const pgid = this.lastXclipPgid;
    this.lastXclipPgid = null;
    try {
      process.kill(-pgid, 'SIGTERM');
    } catch {
      // Already exited when another clipboard owner replaced it
    }
  }

  private probeXclipTargets(expectedMime: string, timeoutMs = 600): Promise<boolean> {
    return new Promise((resolve) => {
      try {
        const child = spawn('xclip', ['-selection', 'clipboard', '-t', 'TARGETS', '-o'], {
          stdio: ['ignore', 'pipe', 'ignore'],
        });
        let out = '';
        let settled = false;
        const finish = (ok: boolean) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(ok);
        };
        const timer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
          finish(false);
        }, timeoutMs);
        child.stdout.on('data', (chunk: Buffer) => {
          out += chunk.toString('utf8');
        });
        child.on('error', () => finish(false));
        child.on('close', (code) => {
          finish(code === 0 && out.includes(expectedMime));
        });
      } catch {
        resolve(false);
      }
    });
  }

  public async pasteImage(
    paneId: string,
    imageBytes: Buffer,
    mimeType: string
  ): Promise<PasteImageResult> {
    this.resolvePaneTarget(paneId);
    const extMap: Record<string, string> = {
      'image/png': 'png',
      'image/jpeg': 'jpg',
      'image/webp': 'webp',
      'image/gif': 'gif',
      'image/bmp': 'bmp',
    };
    const safeMime = extMap[mimeType] ? mimeType : 'image/png';
    const ext = extMap[safeMime] ?? 'png';

    const dir = '/tmp/am-paste';
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const filePath = path.join(dir, `img-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.${ext}`);
    await fs.writeFile(filePath, imageBytes, { mode: 0o600 });

    // xclip 0.13 deadlocks in X11 INCR mode when serving > XExtendedMaxRequestSize (~4 MiB)
    // under concurrent SelectionRequests (causing `agy` to kill `xclip -o` with `signal: killed`).
    // Only load into X11 clipboard when strictly within safe single-shot bounds (<= 3 MiB),
    // verify `TARGETS` responds promptly, and otherwise paste the lossless file path cleanly.
    if (process.env.DISPLAY && imageBytes.length <= XCLIP_SAFE_MAX_BYTES) {
      this.terminateTrackedXclip();
      const loadedPgid = await new Promise<number | null>((resolve) => {
        try {
          const child = spawn('xclip', ['-selection', 'clipboard', '-t', safeMime, '-i', filePath], {
            stdio: 'ignore',
            detached: true,
          });
          const pid = child.pid ?? null;
          let settled = false;
          const finish = (ok: boolean) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(ok ? pid : null);
          };
          const timer = setTimeout(() => {
            if (pid) {
              try {
                process.kill(-pid, 'SIGKILL');
              } catch {
                // ignore
              }
            }
            finish(false);
          }, 1500);
          child.on('error', () => finish(false));
          child.on('exit', (code) => finish(code === 0));
          child.unref();
        } catch {
          resolve(null);
        }
      });

      if (loadedPgid !== null) {
        this.lastXclipPgid = loadedPgid;
        await delay(35);
        const healthy = await this.probeXclipTargets(safeMime, 600);
        if (healthy) {
          await this.sendRawInput(paneId, '\x16');
          return { mode: 'clipboard', path: filePath };
        }
        // Clipboard owner hung or was rejected — clean up and fall back to file path
        this.terminateTrackedXclip();
      }
    }

    await this.pasteText(paneId, `${filePath} `);
    return { mode: 'path', path: filePath };
  }

  public async sendText(paneId: string, text: string, submit = true): Promise<void> {
    const { socketName, rawPaneId } = this.resolvePaneTarget(paneId);
    const normalized = text.replace(/\r\n/g, '\n');

    if (normalized.length > 0) {
      const hasLineBreak = normalized.includes('\n') || normalized.includes('\r');
      if (hasLineBreak || shouldUseAtomicPaste(normalized, { allowBareLineBreak: true })) {
        await this.pasteText(paneId, normalized);
      } else {
        await this.execTmux(['send-keys', '-t', rawPaneId, '-l', '--', normalized], 8000, socketName);
      }
    }

    if (submit) {
      await delay(50);
      await this.execTmux(['send-keys', '-t', rawPaneId, 'Enter'], 5000, socketName);
    }
  }

  public async sendKey(paneId: string, tmuxKey: string): Promise<void> {
    const { socketName, rawPaneId } = this.resolvePaneTarget(paneId);
    if (!ALLOWED_TMUX_KEYS.has(tmuxKey)) {
      throw new Error(`Disallowed tmux key: ${tmuxKey}`);
    }
    await this.execTmux(['send-keys', '-t', rawPaneId, tmuxKey], 5000, socketName);
  }

  public async newWindow(sessionName: string, opts?: NewWindowOptions): Promise<void> {
    await this.createWindow(sessionName, opts);
  }

  public async createWindow(
    sessionName: string,
    opts?: NewWindowOptions
  ): Promise<CreatedTmuxPane> {
    validateTmuxSessionName(sessionName);
    const cleanSession = sessionName.trim();
    const cleanWinName = opts?.windowName?.trim() || undefined;
    const cleanCwd = opts?.cwd?.trim() ? expandLocalTilde(opts.cwd) : undefined;
    const cleanCmd = opts?.command?.trim() || undefined;
    if (cleanWinName) validateNoControlChars(cleanWinName, 'windowName');
    if (cleanCmd) validateNoControlChars(cleanCmd, 'command');

    let sessionExists = false;
    try {
      await this.execTmux(['has-session', '-t', `=${cleanSession}`], 3000);
      sessionExists = true;
    } catch {
      sessionExists = false;
    }

    const args = sessionExists
      ? ['new-window', '-P', '-F', TMUX_CREATED_PANE_FORMAT, '-t', `=${cleanSession}`]
      : ['new-session', '-d', '-P', '-F', TMUX_CREATED_PANE_FORMAT, '-s', cleanSession];

    if (cleanWinName) {
      args.push('-n', cleanWinName);
    }
    if (cleanCwd) {
      args.push('-c', cleanCwd);
    }

    const raw = await this.execTmux(args, 8000);
    const created = parseCreatedPaneOutput(raw);

    // Run startup command inside the interactive login shell so user PATH/nvm/conda/aliases
    // load cleanly and the pane stays alive even after the command exits.
    if (cleanCmd) {
      await this.execTmux(['send-keys', '-t', created.paneId, '-l', '--', cleanCmd], 5000);
      await this.execTmux(['send-keys', '-t', created.paneId, 'C-m'], 5000);
    }

    return created;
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

    const cleanCwd = opts?.cwd?.trim() ? expandLocalTilde(opts.cwd) : undefined;
    const cleanCmd = opts?.command?.trim() || undefined;
    if (cleanCmd) validateNoControlChars(cleanCmd, 'command');

    // Inspect target window and unzoom first if zoomed so pane coordinates are real
    const metaRaw = await this.execTmux(
      ['display-message', '-p', '-t', windowTarget, TMUX_WINDOW_META_FORMAT],
      4000
    );
    const metaParts = metaRaw.trim().split('\t');
    const resolvedWindowId = metaParts[0]?.trim() ?? '';
    validateTmuxWindowId(resolvedWindowId);
    const isZoomed = metaParts[3]?.trim() === '1';

    if (isZoomed) {
      await this.execTmux(['resize-pane', '-Z', '-t', resolvedWindowId], 5000);
    }

    const layoutRaw = await this.execTmux(
      ['list-panes', '-t', resolvedWindowId, '-F', TMUX_WINDOW_PANES_LAYOUT_FORMAT],
      4000
    );
    const panes = parsePaneGeometries(layoutRaw);
    const plan = planNextPaneSplit(panes);

    for (const step of plan.preSplitResize) {
      await this.execTmux(
        ['resize-pane', '-t', step.paneId, '-y', String(step.targetHeight)],
        4000
      ).catch(() => {});
    }

    const splitArgs = ['split-window', plan.direction === 'h' ? '-h' : '-v'];
    if (plan.fullWindow) {
      splitArgs.push('-f');
    }
    splitArgs.push('-P', '-F', TMUX_CREATED_PANE_FORMAT, '-t', plan.targetPaneId);
    if (cleanCwd) {
      splitArgs.push('-c', cleanCwd);
    }

    const createdRaw = await this.execTmux(splitArgs, 8000);
    const created = parseCreatedPaneOutput(createdRaw);

    for (const step of plan.rebalance) {
      await this.execTmux(
        ['resize-pane', '-t', step.paneId, '-y', String(step.targetHeight)],
        4000
      ).catch(() => {});
    }

    // Launch startup command inside the interactive login shell after rebalancing so
    // TUI tools inherit final pane dimensions plus full shell PATH/nvm/conda/aliases.
    if (cleanCmd) {
      await this.execTmux(['send-keys', '-t', created.paneId, '-l', '--', cleanCmd], 5000);
      await this.execTmux(['send-keys', '-t', created.paneId, 'C-m'], 5000);
    }

    return created;
  }

  public async movePane(sourcePaneId: string, target: MovePaneTarget): Promise<MovedTmuxPane> {
    validateTmuxSessionName(target.sessionName);
    const cleanSession = target.sessionName.trim();

    const source = this.resolveMovePaneSource(sourcePaneId);
    const sourceSocket = source.socketName;
    const rawPaneId = source.rawPaneId;

    if ('tmuxSocket' in target) {
      const expectedSocket = target.tmuxSocket || undefined;
      if (expectedSocket !== source.logicalSocket && expectedSocket !== sourceSocket) {
        throw new Error('Cannot move pane across different tmux sockets');
      }
    }

    let rawTargetWindowId: string | undefined;
    if (target.windowId !== undefined) {
      const trimmedWindowId = target.windowId.trim();
      if (!trimmedWindowId) {
        throw new Error('Invalid tmux window id');
      }
      const winTarget = this.resolveMoveWindowTarget(trimmedWindowId);
      if (winTarget.socketName !== sourceSocket || winTarget.logicalSocket !== source.logicalSocket) {
        throw new Error('Cannot move pane across different tmux sockets');
      }
      rawTargetWindowId = winTarget.rawWindowId;
    }

    const formatResult = (moved: MovedTmuxPane): MovedTmuxPane => {
      if (source.scoped && sourceSocket) {
        return {
          paneId: makeScopedTmuxPaneId(sourceSocket, moved.paneId),
          sessionName: moved.sessionName,
          windowId: makeScopedTmuxWindowId(sourceSocket, moved.windowId),
          windowIndex: moved.windowIndex,
        };
      }
      return moved;
    };

    const sourceMetaRaw = await this.execTmux(
      ['display-message', '-p', '-t', rawPaneId, TMUX_MOVE_SOURCE_META_FORMAT],
      4000,
      sourceSocket
    );
    const sourceMeta = parseMoveSourceMeta(sourceMetaRaw);

    if (rawTargetWindowId) {
      const targetMetaRaw = await this.execTmux(
        ['display-message', '-p', '-t', rawTargetWindowId, TMUX_MOVE_TARGET_WINDOW_META_FORMAT],
        4000,
        sourceSocket
      );
      const targetMeta = parseMoveTargetWindowMeta(targetMetaRaw);
      if (targetMeta.sessionName !== cleanSession) {
        throw new Error(
          `Target window ${target.windowId} belongs to session ${targetMeta.sessionName}, not ${cleanSession}`
        );
      }

      if (sourceMeta.windowId === targetMeta.windowId) {
        return formatResult({
          paneId: sourceMeta.paneId,
          sessionName: sourceMeta.sessionName,
          windowId: sourceMeta.windowId,
          windowIndex: sourceMeta.windowIndex,
        });
      }

      // Always target windowId (never a potentially hidden paneId) when unzooming to avoid tmux 3.4 segfault.
      if (sourceMeta.windowZoomed && sourceMeta.windowPanes > 1) {
        await this.execTmux(['resize-pane', '-Z', '-t', sourceMeta.windowId], 5000, sourceSocket);
      }
      if (targetMeta.windowZoomed) {
        await this.execTmux(['resize-pane', '-Z', '-t', targetMeta.windowId], 5000, sourceSocket);
      }

      const layoutRaw = await this.execTmux(
        ['list-panes', '-t', targetMeta.windowId, '-F', TMUX_WINDOW_PANES_LAYOUT_FORMAT],
        4000,
        sourceSocket
      );
      const panes = parsePaneGeometries(layoutRaw);
      const plan = planNextPaneSplit(panes);

      for (const step of plan.preSplitResize) {
        await this.execTmux(
          ['resize-pane', '-t', step.paneId, '-y', String(step.targetHeight)],
          4000,
          sourceSocket
        ).catch(() => {});
      }

      const joinArgs = ['join-pane', '-d', plan.direction === 'h' ? '-h' : '-v'];
      if (plan.fullWindow) {
        joinArgs.push('-f');
      }
      joinArgs.push('-s', rawPaneId, '-t', plan.targetPaneId);
      await this.execTmux(joinArgs, 8000, sourceSocket);

      for (const step of plan.rebalance) {
        await this.execTmux(
          ['resize-pane', '-t', step.paneId, '-y', String(step.targetHeight)],
          4000,
          sourceSocket
        ).catch(() => {});
      }

      const movedRaw = await this.execTmux(
        ['display-message', '-p', '-t', rawPaneId, TMUX_CREATED_PANE_FORMAT],
        4000,
        sourceSocket
      );
      return formatResult(parseMovedPaneOutput(movedRaw));
    }

    try {
      await this.execTmux(['has-session', '-t', `=${cleanSession}`], 3000, sourceSocket);
    } catch {
      throw new Error(`Target tmux session not found: ${cleanSession}`);
    }

    if (sourceMeta.windowZoomed && sourceMeta.windowPanes > 1) {
      await this.execTmux(['resize-pane', '-Z', '-t', sourceMeta.windowId], 5000, sourceSocket);
    }

    if (sourceMeta.windowPanes <= 1) {
      if (sourceMeta.sessionName === cleanSession) {
        return formatResult({
          paneId: sourceMeta.paneId,
          sessionName: sourceMeta.sessionName,
          windowId: sourceMeta.windowId,
          windowIndex: sourceMeta.windowIndex,
        });
      }
      await this.execTmux(
        ['move-window', '-d', '-s', sourceMeta.windowId, '-t', `=${cleanSession}:`],
        8000,
        sourceSocket
      );
    } else {
      await this.execTmux(
        ['break-pane', '-d', '-s', rawPaneId, '-t', `=${cleanSession}:`],
        8000,
        sourceSocket
      );
    }

    const movedRaw = await this.execTmux(
      ['display-message', '-p', '-t', rawPaneId, TMUX_CREATED_PANE_FORMAT],
      4000,
      sourceSocket
    );
    return formatResult(parseMovedPaneOutput(movedRaw));
  }

  public async listPaths(query: string, limit?: number): Promise<HostPathsResponse> {
    return listLocalPaths(query, { limit });
  }

  public async listAgyVariants(): Promise<AgyVariantInfo[]> {
    return this.agyVariantDiscovery();
  }

  public createAgySwitchTransport(paneId: string): AgySwitchTransport {
    const { socketName, rawPaneId } = this.resolvePaneTarget(paneId);
    return createLocalAgySwitchTransport({
      rawPaneId,
      socketName,
    });
  }

  public async openOrCreateWindow(
    sessionName: string,
    opts?: NewWindowOptions
  ): Promise<{ paneId: string; sessionName: string }> {
    const created = await this.createWindow(sessionName, {
      ...opts,
      windowName: opts?.windowName?.trim() ? opts.windowName.trim().slice(0, 40) : undefined,
    });
    return { paneId: created.paneId, sessionName: created.sessionName };
  }

  public async renameSession(oldName: string, newName: string): Promise<void> {
    validateTmuxSessionName(oldName);
    validateTmuxSessionName(newName);
    const cleanOld = oldName.trim();
    const cleanNew = newName.trim();
    if (cleanOld === cleanNew) return;
    await this.execTmux(['rename-session', '-t', `=${cleanOld}`, cleanNew], 6000);
  }

  public async toggleZoomPane(paneId: string): Promise<void> {
    const { socketName, rawPaneId } = this.resolvePaneTarget(paneId);
    const metaRaw = await this.execTmux(
      ['display-message', '-p', '-t', rawPaneId, '#{window_zoomed_flag}\t#{pane_active}\t#{window_panes}'],
      4000,
      socketName
    );
    const parts = metaRaw.trim().split('\t');
    const isZoomed = parts[0] === '1';
    const isActive = parts[1] === '1';
    await this.setPaneZoom(paneId, !(isZoomed && isActive));
  }

  public async setPaneZoom(paneId: string, zoomed: boolean): Promise<PaneZoomResult> {
    const { socketName, rawPaneId } = this.resolvePaneTarget(paneId);
    const metaRaw = await this.execTmux(
      [
        'display-message',
        '-p',
        '-t',
        rawPaneId,
        '#{window_zoomed_flag}\t#{pane_active}\t#{window_panes}\t#{window_id}',
      ],
      4000,
      socketName
    );
    const parts = metaRaw.trim().split('\t');
    const isZoomed = parts[0] === '1';
    const isActive = parts[1] === '1';
    const windowPanes = Number.parseInt(parts[2] ?? '1', 10) || 1;
    const windowId = parts[3]?.trim() || rawPaneId;

    if (windowPanes <= 1) {
      return { changed: false, zoomed: false };
    }

    if (zoomed) {
      if (isZoomed && isActive) {
        return { changed: false, zoomed: true };
      }
      // Always select-pane first (safely unzooms any sibling zoom + activates paneId
      // without ever invoking resize-pane -Z on a hidden non-active pane, avoiding a tmux 3.4 segfault).
      await this.execTmux(['select-pane', '-t', rawPaneId], 5000, socketName);
      await this.execTmux(['resize-pane', '-Z', '-t', rawPaneId], 5000, socketName);
      // Give TUI apps (agy/claude/vim) a brief moment to process SIGWINCH & redraw cleanly
      await delay(110);
      return { changed: true, zoomed: true };
    }

    if (isZoomed) {
      // Target the window when unzooming so we never invoke resize-pane -Z on a hidden pane
      await this.execTmux(['resize-pane', '-Z', '-t', windowId], 5000, socketName);
      return { changed: true, zoomed: false };
    }
    return { changed: false, zoomed: false };
  }

  public async resizeWindow(
    paneId: string,
    cols: number,
    rows: number,
    restoreWindowSize?: TmuxWindowSizeMode
  ): Promise<WindowResizeResult> {
    const { socketName, rawPaneId } = this.resolvePaneTarget(paneId);
    const safeCols = Math.max(30, Math.min(400, Math.floor(cols)));
    const safeRows = Math.max(10, Math.min(160, Math.floor(rows)));

    const metaRaw = await this.execTmux(
      [
        'display-message',
        '-p',
        '-t',
        rawPaneId,
        '#{window_id}\t#{window_width}\t#{window_height}\t#{window-size}',
      ],
      4000,
      socketName
    );
    const parts = metaRaw.trim().split('\t');
    const windowId = parts[0]?.trim() || rawPaneId;
    const prevWidth = Number.parseInt(parts[1] ?? '', 10) || safeCols;
    const prevHeight = Number.parseInt(parts[2] ?? '', 10) || safeRows;
    const prevWindowSize = parts[3]?.trim() || 'latest';

    await this.execTmux(
      ['resize-window', '-t', windowId, '-x', String(safeCols), '-y', String(safeRows)],
      5000,
      socketName
    );

    if (restoreWindowSize === 'unset') {
      await this.execTmux(['set-window-option', '-u', '-t', windowId, 'window-size'], 4000, socketName).catch(
        () => {}
      );
    } else if (restoreWindowSize) {
      await this.execTmux(
        ['set-window-option', '-t', windowId, 'window-size', restoreWindowSize],
        4000,
        socketName
      ).catch(() => {});
    }

    // Give TUI apps (agy/claude/vim) a brief moment to process SIGWINCH & redraw cleanly
    await delay(110);

    const afterRaw = await this.execTmux(
      ['display-message', '-p', '-t', rawPaneId, '#{window_width}\t#{window_height}'],
      3000,
      socketName
    ).catch(() => `${safeCols}\t${safeRows}`);
    const afterParts = afterRaw.trim().split('\t');
    const width = Number.parseInt(afterParts[0] ?? '', 10) || safeCols;
    const height = Number.parseInt(afterParts[1] ?? '', 10) || safeRows;

    return { width, height, prevWidth, prevHeight, prevWindowSize };
  }

  public async killPane(paneId: string): Promise<void> {
    const { socketName, rawPaneId } = this.resolvePaneTarget(paneId);
    await this.execTmux(['kill-pane', '-t', rawPaneId], 5000, socketName);
  }

  public async killSession(sessionName: string): Promise<void> {
    validateTmuxSessionName(sessionName);
    await this.execTmux(['kill-session', '-t', sessionName.trim()], 3000).catch(() => {});
  }

  public async reconnect(): Promise<void> {
    await this.listPanes();
  }

  public async dispose(): Promise<void> {
    this.terminateTrackedXclip();
  }
}
