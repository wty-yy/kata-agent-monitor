import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import * as pty from 'node-pty';
import type WebSocket from 'ws';
import type { ClientPtyMessage, ServerPtyMessage } from '@agent-monitor/shared';
import { parsePaneKey } from '@agent-monitor/shared';
import type { AuthService } from '../auth.js';
import { shellQuote } from '../drivers/tmux-parser.js';
import type { MonitorEngine } from '../engine/monitor.js';

interface ActivePtySession {
  id: string;
  tmpSession: string;
  hostId: string;
  ptyProcess: pty.IPty;
  cleanup: () => Promise<void>;
}

function safeSend(socket: WebSocket, msg: ServerPtyMessage): void {
  if (socket.readyState !== 1) return;
  try {
    socket.send(JSON.stringify(msg));
  } catch {
    // Ignore
  }
}

function clampDim(raw: string | number | undefined, fallback: number, min: number, max: number): number {
  const num = typeof raw === 'number' ? raw : Number.parseInt(String(raw ?? ''), 10);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(num)));
}

export function registerPtyWs(
  app: FastifyInstance,
  auth: AuthService,
  monitor: MonitorEngine
): () => Promise<void> {
  const activeSessions = new Set<ActivePtySession>();

  app.get<{
    Querystring: { paneKey?: string; cols?: string; rows?: string };
  }>('/ws/pty', { websocket: true }, (socket, request) => {
    if (!auth.isRequestAuthenticated(request)) {
      socket.close(4401, 'Unauthorized');
      return;
    }

    const paneKey = request.query?.paneKey;
    if (!paneKey || typeof paneKey !== 'string') {
      safeSend(socket, { type: 'error', message: 'Missing paneKey query parameter' });
      socket.close(4400, 'Missing paneKey');
      return;
    }

    const parsedKey = parsePaneKey(paneKey);
    if (!parsedKey) {
      safeSend(socket, { type: 'error', message: `Invalid paneKey: ${paneKey}` });
      socket.close(4400, 'Invalid paneKey');
      return;
    }

    const pane = monitor.getPane(paneKey);
    const driver = monitor.getDriver(parsedKey.hostId);
    if (!pane || !driver) {
      safeSend(socket, { type: 'error', message: `Pane not found: ${paneKey}` });
      socket.close(4404, 'Pane not found');
      return;
    }

    if ((pane.sourceKind ?? 'tmux') !== 'tmux' || !/^%\d+$/.test(parsedKey.paneId)) {
      safeSend(socket, {
        type: 'error',
        message: pane.tmuxSocket
          ? 'Full window PTY is disabled for external named-socket tmux panes; use single-pane terminal mode instead'
          : 'Full window PTY is only supported for tmux panes',
      });
      socket.close(4400, 'Unsupported pane source');
      return;
    }

    const cols = clampDim(request.query?.cols, 120, 20, 400);
    const rows = clampDim(request.query?.rows, 36, 10, 150);
    const sessionRand = crypto.randomBytes(6).toString('hex');
    const tmpSession = `_am_pty_${sessionRand}`;

    let command: string;
    let args: string[];

    if (driver.isLocal) {
      command = 'tmux';
      args = [
        'new-session',
        '-t',
        pane.sessionName,
        '-s',
        tmpSession,
        ';',
        'set-option',
        '-t',
        tmpSession,
        'destroy-unattached',
        'on',
        ';',
        'set-option',
        '-t',
        tmpSession,
        'status',
        'off',
        ';',
        'select-window',
        '-t',
        `${tmpSession}:${pane.windowIndex}`,
        ';',
        'select-pane',
        '-t',
        `${tmpSession}:${pane.windowIndex}.${pane.paneIndex}`,
      ];
    } else {
      const sshDriver = monitor.getSshDriver(parsedKey.hostId);
      if (!sshDriver) {
        safeSend(socket, { type: 'error', message: `SSH driver unavailable for ${parsedKey.hostId}` });
        socket.close(4500, 'SSH driver unavailable');
        return;
      }
      const remoteCmd = [
        `tmux new-session -t ${shellQuote(pane.sessionName)} -s ${shellQuote(tmpSession)}`,
        `set-option -t ${shellQuote(tmpSession)} destroy-unattached on`,
        `set-option -t ${shellQuote(tmpSession)} status off`,
        `select-window -t ${shellQuote(`${tmpSession}:${pane.windowIndex}`)}`,
        `select-pane -t ${shellQuote(`${tmpSession}:${pane.windowIndex}.${pane.paneIndex}`)}`,
      ].join(' \\; ');
      command = 'ssh';
      args = sshDriver.getSshPtyArgs(remoteCmd);
    }

    let ptyProcess: pty.IPty;
    try {
      ptyProcess = pty.spawn(command, args, {
        name: 'xterm-256color',
        cols,
        rows,
        cwd: process.env.HOME || process.cwd(),
        env: {
          ...process.env,
          TERM: 'xterm-256color',
          COLORTERM: 'truecolor',
        },
      });
    } catch (err) {
      safeSend(socket, {
        type: 'error',
        message: `Failed to spawn PTY: ${err instanceof Error ? err.message : String(err)}`,
      });
      socket.close(4500, 'PTY spawn failed');
      return;
    }

    let cleanedUp = false;
    let outBuffer = '';
    let outFlushTimer: NodeJS.Timeout | null = null;
    const PTY_COALESCE_MS = 12;
    const PTY_FLUSH_HIGH_WATER = 16 * 1024;

    const flushOutBuffer = () => {
      if (outFlushTimer !== null) {
        clearTimeout(outFlushTimer);
        outFlushTimer = null;
      }
      if (!outBuffer) return;
      const chunk = outBuffer;
      outBuffer = '';
      safeSend(socket, { type: 'output', data: chunk });
    };

    const cleanup = async (): Promise<void> => {
      if (cleanedUp) return;
      cleanedUp = true;
      if (outFlushTimer !== null) {
        clearTimeout(outFlushTimer);
        outFlushTimer = null;
      }
      outBuffer = '';
      activeSessions.delete(sessionRecord);

      try {
        ptyProcess.kill();
      } catch {
        // Ignore if already exited
      }

      if (driver.killSession) {
        await driver.killSession(tmpSession).catch(() => {});
      }
    };

    const sessionRecord: ActivePtySession = {
      id: sessionRand,
      tmpSession,
      hostId: parsedKey.hostId,
      ptyProcess,
      cleanup,
    };
    activeSessions.add(sessionRecord);

    safeSend(socket, { type: 'ready', paneKey, cols, rows });

    ptyProcess.onData((data) => {
      outBuffer += data;
      if (outBuffer.length >= PTY_FLUSH_HIGH_WATER) {
        flushOutBuffer();
      } else if (outFlushTimer === null) {
        outFlushTimer = setTimeout(flushOutBuffer, PTY_COALESCE_MS);
      }
    });

    ptyProcess.onExit(({ exitCode, signal }) => {
      flushOutBuffer();
      safeSend(socket, {
        type: 'exit',
        code: typeof exitCode === 'number' ? exitCode : null,
        signal,
      });
      void cleanup();
      if (socket.readyState === 1) {
        socket.close(1000, 'PTY exited');
      }
    });

    socket.on('message', (rawData) => {
      try {
        const text = typeof rawData === 'string' ? rawData : rawData.toString('utf8');
        const msg = JSON.parse(text) as Partial<ClientPtyMessage>;
        if (!msg || typeof msg.type !== 'string') return;

        if (msg.type === 'ping') {
          safeSend(socket, { type: 'pong', ts: Date.now() });
        } else if (msg.type === 'input' && typeof msg.data === 'string') {
          ptyProcess.write(msg.data);
        } else if (msg.type === 'resize') {
          const nextCols = clampDim(msg.cols, cols, 20, 400);
          const nextRows = clampDim(msg.rows, rows, 10, 150);
          try {
            ptyProcess.resize(nextCols, nextRows);
          } catch {
            // Ignore resize on closing pty
          }
        }
      } catch {
        // Ignore malformed message
      }
    });

    socket.on('close', () => {
      void cleanup();
    });

    socket.on('error', () => {
      void cleanup();
    });
  });

  return async () => {
    const pending = Array.from(activeSessions).map((s) => s.cleanup());
    await Promise.allSettled(pending);
  };
}
