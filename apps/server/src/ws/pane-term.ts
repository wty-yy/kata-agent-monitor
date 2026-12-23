import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type WebSocket from 'ws';
import {
  MAX_ATOMIC_PASTE_CHARS,
  computePaneTermDelta,
  createPaneTermStateFromFrame,
  parsePaneKey,
  shouldUseAtomicPaste,
  type ClientPaneTermMessage,
  type PaneTermState,
  type PaneTerminalFrame,
  type ServerPaneTermMessage,
} from '@agent-monitor/shared';
import type { AuthService } from '../auth.js';
import type { MonitorEngine } from '../engine/monitor.js';

function safeSend(socket: WebSocket, msg: ServerPaneTermMessage): void {
  if (socket.readyState !== 1) return;
  try {
    socket.send(JSON.stringify(msg));
  } catch {
    // Ignore transient send error
  }
}

function sha1(text: string): string {
  return crypto.createHash('sha1').update(text).digest('hex');
}

function clampInputPayload(data: string): string {
  if (data.length <= MAX_ATOMIC_PASTE_CHARS) return data;
  let end = MAX_ATOMIC_PASTE_CHARS;
  // Never slice a UTF-16 surrogate pair in half
  const lastCode = data.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return data.slice(0, end);
}

interface PendingInputOp {
  kind: 'input' | 'paste';
  data: string;
}

/**
 * Single-Pane Interactive xterm.js WebSocket endpoint (`/ws/pane-term`).
 * Streams ONLY the targeted tmux pane's screen + scrollback + exact cursor coordinates
 * and forwards raw terminal input bytes directly into that pane via `tmux send-keys -H`,
 * without ever showing sibling split panes or resizing the user's desktop tmux window.
 *
 * Protocol v2 (`?protocol=2`) emits compact line-level incremental `frame_delta` updates
 * (including scroll-shift & history shift/append detection) and supports `pause`/`resume`.
 */
export function registerPaneTermWs(
  app: FastifyInstance,
  auth: AuthService,
  monitor: MonitorEngine
): () => void {
  const cleanups = new Set<() => void>();

  app.get<{
    Querystring: { paneKey?: string; historyLines?: string; protocol?: string };
  }>('/ws/pane-term', { websocket: true }, (socket, request) => {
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
    if (!parsedKey || !/^%\d+$/.test(parsedKey.paneId)) {
      safeSend(socket, { type: 'error', message: `Invalid paneKey: ${paneKey}` });
      socket.close(4400, 'Invalid paneKey');
      return;
    }

    const driver = monitor.getDriver(parsedKey.hostId);
    if (!driver || !driver.capturePaneFrame || !driver.sendRawInput) {
      safeSend(socket, { type: 'error', message: `Single-pane stream unavailable for ${parsedKey.hostId}` });
      socket.close(4404, 'Host driver unavailable');
      return;
    }

    const protocol: 1 | 2 = request.query?.protocol === '2' ? 2 : 1;
    const parsedHistory = Number.parseInt(String(request.query?.historyLines ?? '400'), 10);
    const historyLines = Number.isFinite(parsedHistory)
      ? Math.max(0, Math.min(1000, parsedHistory))
      : 400;

    let closed = false;
    let paused = false;
    let inFlight = false;
    let pendingPoll = false;
    let pendingForce = false;
    let lastFrameHash: string | null = null;
    let lastHistoryHash: string | null = null;
    let lastTermState: PaneTermState | null = null;
    let frameSeq = 0;
    let consecutiveErrors = 0;
    let followUpTimer: NodeJS.Timeout | null = null;
    let inputSeq = 0;

    const emitFrameIfChanged = (
      frameData: Awaited<ReturnType<NonNullable<typeof driver.capturePaneFrame>>>,
      force = false
    ): void => {
      if (closed) return;
      consecutiveErrors = 0;

      const historyHash = sha1(frameData.historyAnsi);
      const mouseEnabled = Boolean(frameData.mouseEnabled);
      const mouseSgr = Boolean(frameData.mouseSgr);
      const frameHash = sha1(
        `${frameData.width}x${frameData.height}:${frameData.cursorX},${frameData.cursorY}:${frameData.cursorVisible ? 1 : 0}:${frameData.alternateOn ? 1 : 0}:${mouseEnabled ? 1 : 0}:${mouseSgr ? 1 : 0}\0${historyHash}\0${frameData.screenAnsi}`
      );

      if (!force && frameHash === lastFrameHash) {
        return;
      }

      const capturedAt = Date.now();
      const historyChanged = lastHistoryHash === null || historyHash !== lastHistoryHash;
      lastFrameHash = frameHash;
      lastHistoryHash = historyHash;

      const fullFrame: PaneTerminalFrame = {
        paneKey,
        width: frameData.width,
        height: frameData.height,
        cursorX: frameData.cursorX,
        cursorY: frameData.cursorY,
        cursorVisible: frameData.cursorVisible,
        alternateOn: frameData.alternateOn,
        mouseEnabled,
        mouseSgr,
        historyAnsi: historyChanged ? frameData.historyAnsi : '',
        screenAnsi: frameData.screenAnsi,
        capturedAt,
      };

      if (protocol === 2) {
        const nextState = createPaneTermStateFromFrame({
          ...fullFrame,
          historyAnsi: frameData.historyAnsi,
        });

        if (!force && lastTermState !== null) {
          const delta = computePaneTermDelta(
            lastTermState,
            nextState,
            frameSeq + 1,
            frameSeq,
            capturedAt
          );
          if (!delta) return;
          frameSeq = delta.seq;
          lastTermState = nextState;
          safeSend(socket, { type: 'frame_delta', delta });
          return;
        }

        frameSeq += 1;
        lastTermState = nextState;
        safeSend(socket, {
          type: 'frame',
          seq: frameSeq,
          historyChanged: true,
          frame: {
            ...fullFrame,
            historyAnsi: frameData.historyAnsi,
          },
        });
        return;
      }

      safeSend(socket, {
        type: 'frame',
        historyChanged,
        frame: fullFrame,
      });
    };

    // Ordered FIFO queue: adjacent Tier-1 raw inputs coalesce for low-latency bursts (e.g. wheel swipes),
    // while Tier-2 atomic paste operations act as strict FIFO barriers so `paste` followed by `Enter` never reorders.
    const pendingOps: PendingInputOp[] = [];
    let flushingInput = false;

    const flushPendingInput = async (): Promise<void> => {
      if (flushingInput || closed) return;
      flushingInput = true;
      try {
        while (!closed && pendingOps.length > 0) {
          const op = pendingOps.shift()!;
          if (!op.data) continue;
          paused = false;
          inputSeq += 1;

          let frameData: Awaited<ReturnType<NonNullable<typeof driver.capturePaneFrame>>> | null = null;
          if (op.kind === 'paste') {
            if (driver.pasteTextAndCapture) {
              frameData = await driver.pasteTextAndCapture(
                parsedKey.paneId,
                op.data,
                historyLines
              );
            } else if (driver.pasteText) {
              await driver.pasteText(parsedKey.paneId, op.data);
            } else if (driver.sendRawInputAndCapture) {
              frameData = await driver.sendRawInputAndCapture(
                parsedKey.paneId,
                op.data,
                historyLines
              );
            } else {
              await driver.sendRawInput!(parsedKey.paneId, op.data);
            }
          } else if (driver.sendRawInputAndCapture) {
            frameData = await driver.sendRawInputAndCapture(
              parsedKey.paneId,
              op.data,
              historyLines
            );
          } else {
            await driver.sendRawInput!(parsedKey.paneId, op.data);
          }

          if (monitor.getPane(paneKey)?.unread) {
            monitor.setPaneRead(paneKey, false);
          }

          if (frameData) {
            emitFrameIfChanged(frameData, false);
            scheduleFollowUp(130);
          } else {
            void pollOnce(false);
            scheduleFollowUp(110);
          }
        }
      } catch (err) {
        if (!closed) {
          safeSend(socket, {
            type: 'error',
            message: err instanceof Error ? err.message : 'Input send failed',
          });
        }
      } finally {
        flushingInput = false;
        if (!closed && pendingOps.length > 0) {
          void flushPendingInput();
        }
      }
    };

    const pollOnce = async (force = false): Promise<void> => {
      if (closed) return;
      if (paused && !force) return;
      if (inFlight) {
        pendingPoll = true;
        if (force) pendingForce = true;
        return;
      }
      const startSeq = inputSeq;
      inFlight = true;
      try {
        const frameData = await driver.capturePaneFrame!(parsedKey.paneId, historyLines);
        // Drop stale background poll if newer input/paste was dispatched while this capture was in flight
        if (startSeq !== inputSeq && lastFrameHash !== null) {
          return;
        }
        emitFrameIfChanged(frameData, force);
      } catch (err) {
        consecutiveErrors++;
        const errMsg = err instanceof Error ? err.message : 'Pane capture failed';
        if (/can't find pane|no such pane/i.test(errMsg) && !closed) {
          safeSend(socket, {
            type: 'closed',
            reason: 'Pane no longer exists',
          });
          cleanup();
          try {
            socket.close(1000, 'Pane closed');
          } catch {
            // Ignore
          }
          return;
        }
        if ((consecutiveErrors === 3 || (consecutiveErrors > 3 && consecutiveErrors % 20 === 0)) && !closed) {
          safeSend(socket, {
            type: 'error',
            message: errMsg,
          });
        }
      } finally {
        inFlight = false;
        if ((pendingForce || pendingPoll) && !closed) {
          const nextForce = pendingForce;
          pendingForce = false;
          pendingPoll = false;
          if (!paused || nextForce) {
            void pollOnce(nextForce);
          }
        }
      }
    };

    const scheduleFollowUp = (delayMs: number) => {
      if (closed) return;
      if (followUpTimer !== null) {
        clearTimeout(followUpTimer);
      }
      followUpTimer = setTimeout(() => {
        followUpTimer = null;
        if (!flushingInput && !paused) {
          void pollOnce(false);
        }
      }, delayMs);
    };

    const pollIntervalMs = driver.isLocal ? 180 : 350;
    const timer = setInterval(() => {
      if (flushingInput || paused) return;
      void pollOnce(false);
    }, pollIntervalMs);

    const cleanup = (closeSocket = false) => {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      if (followUpTimer !== null) {
        clearTimeout(followUpTimer);
        followUpTimer = null;
      }
      cleanups.delete(disposeClient);
      if (closeSocket && (socket.readyState === 0 || socket.readyState === 1)) {
        try {
          socket.close(1001, 'Server shutting down');
        } catch {
          // Ignore
        }
      }
    };
    const disposeClient = () => cleanup(true);
    cleanups.add(disposeClient);

    // Send initial frame immediately
    void pollOnce(true);

    socket.on('message', (rawData) => {
      try {
        const text = typeof rawData === 'string' ? rawData : rawData.toString('utf8');
        const msg = JSON.parse(text) as Partial<ClientPaneTermMessage>;
        if (!msg || typeof msg.type !== 'string') return;

        if (msg.type === 'ping') {
          safeSend(socket, { type: 'pong', ts: Date.now() });
        } else if (msg.type === 'pause') {
          paused = true;
        } else if (msg.type === 'resume') {
          paused = false;
          void pollOnce(false);
        } else if (msg.type === 'refresh') {
          paused = false;
          void pollOnce(true);
        } else if (msg.type === 'paste' && typeof msg.data === 'string' && msg.data.length > 0) {
          pendingOps.push({ kind: 'paste', data: clampInputPayload(msg.data) });
          void flushPendingInput();
        } else if (msg.type === 'input' && typeof msg.data === 'string' && msg.data.length > 0) {
          const clamped = clampInputPayload(msg.data);
          // Inspect BEFORE coalescing so fast keystrokes (`y\r` + `y\r`) never get misclassified as paste,
          // while bulk external/legacy `input` payloads still route atomically through paste-buffer.
          if (shouldUseAtomicPaste(clamped)) {
            pendingOps.push({ kind: 'paste', data: clamped });
          } else {
            const tail = pendingOps[pendingOps.length - 1];
            if (tail && tail.kind === 'input' && tail.data.length + clamped.length <= MAX_ATOMIC_PASTE_CHARS) {
              tail.data += clamped;
            } else {
              pendingOps.push({ kind: 'input', data: clamped });
            }
          }
          void flushPendingInput();
        }
      } catch {
        // Ignore malformed message
      }
    });

    socket.on('close', () => cleanup(false));
    socket.on('error', () => cleanup(false));
  });

  return () => {
    for (const fn of Array.from(cleanups)) {
      fn();
    }
    cleanups.clear();
  };
}
